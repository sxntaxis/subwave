import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { R9_AFFINITY_SHA256, membershipSha256, parseCaptionBindings, bindCaptionContext, projectShowCaptionAffinity } from '../src/music/clap2-show-caption.js';
import type { FinalistSnapshot } from '../src/music/clap2-finalist-evidence.js';
const reportHash='daf00d2d4a2b821aeaef4f88b5ca1f5a5e547960b4252aea2697f88753c7c516';
const caption='Warm fixture music with spacious percussion.';
const textSha256=createHash('sha256').update(caption).digest('hex');
const rawIds=new Set(['a','b','c']);
const membership=membershipSha256(rawIds)!;
const model={repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'};
const score={draftShowId:'F01',trackId:'a',cosine:.25,poolPercentile:.75,sourceDeviceId:'1',sourceFileId:'2',sourceSizeBytes:'3',sourceMtimeNs:'4'};
function fixture(){return {asset:{format:'r9-clap2-caption-affinity-offline-v1',status:'offline_unbound_not_runtime_authorized',model:{...model},sources:{'MUSICAL_ATLAS_CATALOGUE_V1_REPORT.zip':reportHash},pools:[{draftShowId:'F01',acousticCaption:caption,textSha256,membershipSha256:membership,trackCount:3}],rows:[{...score},{...score,trackId:'b',cosine:.1,poolPercentile:.25}],missing:[{draftShowId:'F01',trackId:'c',state:'unreadable'}]},mapping:{format:'r9-clap2-caption-bindings-v1',generation:CLAP2_GENERATION,affinitySha256:R9_AFFINITY_SHA256,shows:[{draftShowId:'F01',showId:'s_r9_f01',playlistId:'actual-playlist',membershipSha256:membership,textSha256}]}};}
const show={id:'s_r9_f01',playlistStrict:true,playlistIds:['actual-playlist']};
function bound(){const f=fixture();return parseCaptionBindings(f.asset,f.mapping)!;}
const context=()=>bindCaptionContext(bound(),show,rawIds,new Set(['a','c']))!;
const blob=()=>{const v=Buffer.alloc(2560);v.writeFloatLE(1,0);return v;};
function snapshot():FinalistSnapshot{return {generation:CLAP2_GENERATION,header:{generation_id:CLAP2_GENERATION,manifest_json:JSON.stringify({model}),provenance_json:JSON.stringify({report_sha256:reportHash,layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'})},rows:[{id:'a',recording:{id:'a',library:'fixture',historical_state:'complete',source_device_id:'1',source_file_id:'2',source_size_bytes:'3',source_mtime_ns:'4',source_frames:1000,sample_rate_hz:10,source_channels:2,identity_f32le:blob()},windows:[0,150,450,750,900].map((start_frame,ordinal)=>({ordinal,start_frame,end_frame:start_frame+100,raw_norm:1,rms_linear:.1,vector_f32le:blob()}))},{id:'c',windows:[]}]};}
test('raw membership digest is stable under order and permits a distinct effective pool',()=>{
  assert.equal(membershipSha256(new Set(['c','a','b'])),membership);
  assert.ok(context());
  assert.equal(bindCaptionContext(bound(),show,new Set(['a','c']),new Set(['a','c'])),null);
  assert.equal(bindCaptionContext(bound(),show,rawIds,new Set(['outside'])),null);
});
test('only the actual mapped strict single playlist and show can bind',()=>{
  for(const wrong of [{...show,id:'s_cd1a38'},{...show,playlistStrict:false},{...show,playlistIds:['replacement']},{...show,playlistIds:['actual-playlist','another']}]) assert.equal(bindCaptionContext(bound(),wrong,rawIds,rawIds),null);
});
test('edited captions, incomplete mappings, wrong generations, duplicates and altered pool membership reject',()=>{
  const f=fixture();f.asset.pools[0].acousticCaption+='!';assert.equal(parseCaptionBindings(f.asset,f.mapping),null);
  const g=fixture();g.mapping.shows=[];assert.equal(parseCaptionBindings(g.asset,g.mapping),null);
  const h=fixture();h.mapping.generation='legacy';assert.equal(parseCaptionBindings(h.asset,h.mapping),null);
  const j=fixture();j.asset.rows.push({...score});assert.equal(parseCaptionBindings(j.asset,j.mapping),null);
  const k=fixture();k.asset.rows[1].trackId='outside';assert.equal(parseCaptionBindings(k.asset,k.mapping),null);
});
test('frozen rank is reported separately, no missing-as-zero or private source data',()=>{
  const result=projectShowCaptionAffinity(snapshot(),['a','c'],context())!;
  assert.deepEqual(result.candidates,[{id:'a',cosine:.25,frozen_pool_midrank:.75},{id:'c',cosine:null,frozen_pool_midrank:null}]);
  assert.equal(result.reference_pool_count,3);assert.equal(result.reference_scored_count,2);
  assert.ok(!JSON.stringify(result).includes('source_file_id'));
  assert.equal(projectShowCaptionAffinity(snapshot(),['b'],context()),null);
});
test('changed source or invalidated row cannot retain a historical score',()=>{
  const s=snapshot();s.rows[0].recording!.source_mtime_ns='5';
  assert.equal(projectShowCaptionAffinity(s,['a'],context())?.candidates[0].cosine,null);
  s.rows[0].recording=undefined;s.rows[0].windows=[];
  assert.equal(projectShowCaptionAffinity(s,['a'],context())?.candidates[0].frozen_pool_midrank,null);
});
test('wrong active generation or different staged report suppresses evidence',()=>{
  const s=snapshot();assert.equal(projectShowCaptionAffinity({...s,generation:'legacy'},['a'],context()),null);
  s.header!.provenance_json=JSON.stringify({...JSON.parse(s.header!.provenance_json),report_sha256:'wrong'});
  assert.equal(projectShowCaptionAffinity(s,['a'],context()),null);
});
test('dynamic caption evidence admits changed membership and scores only effective available identities',()=>{
  const pools=bound();const pool=pools.get(show.id)!;const vector=new Float32Array(640);vector[0]=1;pool.captionVector=vector;
  const changed=bindCaptionContext(pools,show,new Set(['a','c','new']),new Set(['a','c','new']))!;
  assert.ok(changed);assert.equal(changed.frozenMembership,false);
  const s=snapshot();s.rows.push({...s.rows[0],id:'new',recording:{...s.rows[0].recording!,id:'new'}});
  assert.deepEqual(projectShowCaptionAffinity(s,['a','c','new'],changed)?.candidates,[{id:'a',cosine:1,frozen_pool_midrank:null},{id:'c',cosine:null,frozen_pool_midrank:null},{id:'new',cosine:1,frozen_pool_midrank:null}]);
  assert.equal(projectShowCaptionAffinity(s,['b'],changed),null);
  const original=bindCaptionContext(pools,show,rawIds,new Set(['a']))!;
  s.rows[0].recording!.source_mtime_ns='5';
  assert.deepEqual(projectShowCaptionAffinity(s,['a'],original)?.candidates,[{id:'a',cosine:1,frozen_pool_midrank:null}]);
});
