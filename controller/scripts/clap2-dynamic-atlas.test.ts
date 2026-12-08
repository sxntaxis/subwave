import test from 'node:test';
import assert from 'node:assert/strict';
import { dynamicAtlasBits } from '../src/music/library-db/clap2-atlas-query.mjs';
const identity=()=>{const b=Buffer.alloc(2560);b.writeFloatLE(1,0);return b;};
test('new identities use frozen thresholds and unnormalized prompt means',()=>{
 const probes=new Float32Array(3*640);probes[0]=.25;probes[640]=-.5;probes[1280]=.5;
 const concepts=[{threshold:.3},{threshold:-.5},{threshold:.5}];
 assert.deepEqual(dynamicAtlasBits(identity(),probes,concepts),Uint8Array.of(6));
 assert.equal(dynamicAtlasBits(Buffer.alloc(2560),probes,concepts),null);
 assert.equal(dynamicAtlasBits(identity(),new Float32Array(1),concepts),null);
 probes[0]=NaN;assert.equal(dynamicAtlasBits(identity(),probes,concepts),null);
});

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { ATLAS_PROBES_SHA, queryAtlasLandscape } from '../src/music/library-db/clap2-atlas-query.mjs';
import { CLAP2_ID } from '../src/music/library-db/acoustic-generation.mjs';
test('actual probe asset scores new and modified admitted identities but rejects invalid and retired rows',{skip:!process.env.ATLAS_TEST_INDEX||!process.env.ATLAS_TEST_LIVE||!process.env.ATLAS_TEST_PROBES},()=>{
 const raw=readFileSync(process.env.ATLAS_TEST_PROBES!);assert.equal(createHash('sha256').update(raw).digest('hex'),ATLAS_PROBES_SHA);
 const probes=new Float32Array(3297*640);for(let i=0;i<probes.length;i++)probes[i]=raw.readFloatLE(i*4);
 const index=new DatabaseSync(process.env.ATLAS_TEST_INDEX!,{readOnly:true}),source=new DatabaseSync(process.env.ATLAS_TEST_LIVE!,{readOnly:true}),db=new DatabaseSync(':memory:');
 try{
  const samples=source.prepare("SELECT id,identity_f32le FROM clap2_recordings WHERE historical_state='complete' ORDER BY id LIMIT 2").all() as {id:string;identity_f32le:Uint8Array}[];
  db.exec('CREATE TABLE tracks(id TEXT PRIMARY KEY);CREATE TABLE clap2_recordings(id TEXT PRIMARY KEY,historical_state TEXT,identity_f32le BLOB);CREATE TABLE clap2_generation(singleton INTEGER PRIMARY KEY,generation_id TEXT);CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT)');
  db.prepare('INSERT INTO clap2_generation VALUES(1,?)').run(CLAP2_ID);db.prepare("INSERT INTO clap2_activation VALUES(1,?,'fixture')").run(CLAP2_ID);
  for(const [id,bytes] of [[samples[0].id,samples[1].identity_f32le],['new',samples[1].identity_f32le],['invalid',Buffer.alloc(2560)],['retired',samples[1].identity_f32le]] as const){
   db.prepare('INSERT INTO clap2_recordings VALUES(?,?,?)').run(id,'complete',bytes);if(id!=='retired')db.prepare('INSERT INTO tracks VALUES(?)').run(id);
  }
  const wrapper={prepare:(sql:string)=>db.prepare(sql),transaction:(fn:()=>unknown)=>()=>{db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
  const job={generation:CLAP2_ID,activationToken:'fixture',scopes:{configured:[samples[0].id,'new','invalid','retired']}};
  assert.equal(queryAtlasLandscape(wrapper,index,job).scopes.configured.covered,0);
  const result=queryAtlasLandscape(wrapper,index,{...job,probes});assert.equal(result.scopes.configured.covered,2);assert.equal(result.scopes.configured.missing_or_changed,2);
  assert.throws(()=>queryAtlasLandscape(wrapper,index,{...job,probes,activationToken:'retired'}));
 }finally{source.close();index.close();db.close();}
});
