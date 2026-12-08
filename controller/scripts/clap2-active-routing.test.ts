import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acousticGeneration, sameAcousticGeneration, CLAP2_ID } from '../src/music/library-db/acoustic-generation.mjs';
import { readClap2Activation } from '../src/music/clap2-active-binding.js';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { clap2EncoderOptions } from '../src/music/clap2-runtime-encoder.js';
function fixture(marker: boolean, row?: unknown) {
  return { name: '/scratch/db', prepare(sql: string) { return { get: () => sql.includes('sqlite_master') ? (marker ? {name:'clap2_activation'} : undefined) : row }; } };
}
test('staging alone is legacy, valid marker selects exactly the 640-D generation', () => {
  assert.equal(CLAP2_ID, CLAP2_GENERATION);
  const legacy = acousticGeneration(fixture(false));
  assert.deepEqual(legacy, {kind:'legacy',table:'track_audio_vectors',dimension:512,token:'legacy'});
  const db = fixture(true,{generation_id:CLAP2_ID,matched_generation:CLAP2_ID,activation_token:'a'});
  const active = acousticGeneration(db);
  assert.deepEqual(active, {kind:'clap2',table:'clap2_identity_vectors',dimension:640,token:'a'});
  assert.equal(readClap2Activation(db,'nonce')?.activationToken,'a');
  assert.equal(sameAcousticGeneration(active, legacy),false);
});
test('invalid or missing active generation never falls back to legacy', () => {
  for (const row of [undefined,{generation_id:'bad',activation_token:'a'},{generation_id:CLAP2_ID,matched_generation:CLAP2_ID,activation_token:''},{generation_id:CLAP2_ID,matched_generation:CLAP2_ID,activation_token:2}]) {
    const db = fixture(true,row);
    assert.equal(acousticGeneration(db).table,null);
    assert.equal(readClap2Activation(db,'nonce'),null);
  }
  assert.equal(acousticGeneration({prepare(){throw new Error('unreadable');}}).kind,'unavailable');
});
test('cutover token fences late results independently of model revision', () => {
  const a=acousticGeneration(fixture(true,{generation_id:CLAP2_ID,matched_generation:CLAP2_ID,activation_token:'a'}));
  const b=acousticGeneration(fixture(true,{generation_id:CLAP2_ID,matched_generation:CLAP2_ID,activation_token:'b'}));
  assert.equal(sameAcousticGeneration(a,b),false);
  assert.equal(sameAcousticGeneration(a,{...a}),true);
});
test('qualified worker must be configured explicitly, never found via PATH or a guessed media root', () => {
  const env={SUBWAVE_CLAP2_PYTHON:'/venv/python',SUBWAVE_CLAP2_WORKER:'/source/encoder_worker.py',SUBWAVE_CLAP2_COMPLETE_ROOT:'/scratch/audio',SUBWAVE_CLAP2_SNAPSHOT:'/model/snapshot'};
  assert.equal(clap2EncoderOptions({}),null);
  assert.equal(clap2EncoderOptions({...env,SUBWAVE_CLAP2_PYTHON:'python'}),null);
  assert.equal(clap2EncoderOptions({...env,SUBWAVE_CLAP2_COMPLETE_ROOT:undefined}),null);
  const options=clap2EncoderOptions(env);
  assert.deepEqual(options?.args,['/source/encoder_worker.py']);
  assert.equal(options?.executable,'/venv/python');
});
