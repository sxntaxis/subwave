import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSourceObserver, stageOriginal } from '../src/music/clap2-original-source.js';
import { runClap2Job, type IncrementalDependencies } from '../src/music/clap2-incremental-job.js';
import type { EncodedAudio } from '../src/music/clap2-encoder-client.js';
import type { SourceObservation } from '../src/music/clap2-original-source.js';

async function fixture(fn: (root:string, stage:string, file:string)=>Promise<void>) {
  const base=await mkdtemp(join(tmpdir(),'clap2-original-test-'));
  try {
    const root=join(base,'library'), stage=join(base,'stage');
    await mkdir(root); await mkdir(stage);
    const file=join(root,'song.flac'); await writeFile(file,Buffer.from([1,2,3,4,5]));
    await fn(root,stage,file);
  } finally { await rm(base,{recursive:true,force:true}); }
}
test('exact source ID, source namespace and complete original bytes',()=>fixture(async(root,stage,file)=>{
  const observe=createSourceObserver(id=>id==='known'?{libraryRoot:'/music/Personal',relativePath:'song.flac',missing:0}:null,{'/music/Personal':{library:'Personal',path:root}});
  assert.equal(await observe('unknown'),null);
  const original=await observe('known'); assert.ok(original);
  const s=await stat(file,{bigint:true}); assert.equal(original.source.mtimeNs,String(s.mtimeNs));
  const copy=await stageOriginal(original,stage);
  assert.equal(copy.complete,true); assert.equal(copy.expectedBytes,5); assert.deepEqual(await readFile(copy.path),await readFile(file));
  await copy.cleanup(); await assert.rejects(stat(copy.path));
}));
test('unknown root, missing record, path traversal, symlink escape are rejected',()=>fixture(async(root,stage)=>{
  const outside=join(stage,'other'); await writeFile(outside,'secret'); await symlink(outside,join(root,'escape'));
  const roots={'/music/Personal':{library:'Personal',path:root}};
  for (const row of [
    {libraryRoot:'/music/Other',relativePath:'song.flac',missing:0},
    {libraryRoot:'/music/Personal',relativePath:'song.flac',missing:1},
    {libraryRoot:'/music/Personal',relativePath:'../stage/other',missing:0},
    {libraryRoot:'/music/Personal',relativePath:'escape',missing:0},
  ]) assert.equal(await createSourceObserver(()=>row,roots)('known'),null);
}));
test('changed original before copy cannot be staged',()=>fixture(async(root,stage,file)=>{
  const original=await createSourceObserver(()=>({libraryRoot:'/music/Personal',relativePath:'song.flac',missing:0}),{'/music/Personal':{library:'Personal',path:root}})('known'); assert.ok(original);
  await writeFile(file,'changed file'); await assert.rejects(stageOriginal(original,stage));
}));
const before:SourceObservation={path:'/original',source:{library:'Personal',deviceId:'1',fileId:'2',sizeBytes:'5',mtimeNs:'3'}};
const changed:SourceObservation={...before,source:{...before.source,mtimeNs:'4'}};
function job(observations:(SourceObservation|null)[], options: {encodeFails?:boolean; commitFails?:boolean; stageFails?:boolean}={}) {
  const calls:string[]=[];
  const deps:IncrementalDependencies={
    observe:async()=>{calls.push('observe');return observations.shift()??null;},
    begin:(id,source)=>{calls.push('begin');return {id,source,activationToken:'original-ticket'};},
    invalidate:(ticket)=>{assert.equal(ticket.activationToken,'original-ticket');calls.push('invalidate');return true;},
    stage:async()=>{calls.push('stage');if(options.stageFails)throw Error('changed');return {path:'/staged',expectedBytes:5,complete:true,cleanup:async()=>{calls.push('cleanup');}};},
    encode:async()=>{calls.push('encode');return options.encodeFails?{ok:false,reason:'busy'}:{ok:true,value:{} as EncodedAudio};},
    commit:()=>{calls.push('commit');return !options.commitFails;},
  };return {calls,result:runClap2Job('id',deps)};
}
test('successful job re-observes before and after encoding and cleans up',async()=>{
  const j=job([before,before,before]); assert.equal(await j.result,'stored'); assert.deepEqual(j.calls,['observe','begin','stage','observe','encode','observe','commit','cleanup']);
});
test('changed source before inference or during inference fences stale evidence',async()=>{
  for(const observations of [[before,changed],[before,before,changed]]) {
    const j=job(observations);assert.equal(await j.result,'source-changed'); assert.ok(j.calls.includes('invalidate'));assert.ok(!j.calls.includes('commit'));assert.equal(j.calls.at(-1),'cleanup');
  }
});
test('unavailable observation, encoder failure, and stale commit never publish',async()=>{
  for(const [observations,opts,outcome] of [
    [[before,null],{},'source-unavailable'],[[before,before,before],{encodeFails:true},'encode-deferred'],[[before,before,before],{commitFails:true},'not-committed'],
  ] as const) {
    const j=job([...observations],opts); assert.equal(await j.result,outcome); assert.equal(j.calls.at(-1),'cleanup'); assert.ok(!j.calls.includes('invalidate'));
  }
});
test('failed transfer re-observes to withdraw confirmed changed evidence',async()=>{
  const j=job([before,changed],{stageFails:true});assert.equal(await j.result,'source-changed');assert.deepEqual(j.calls,['observe','begin','stage','observe','invalidate']);
});
