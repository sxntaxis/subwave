import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { projectClap2Finalists, type FinalistSnapshot } from '../src/music/clap2-finalist-evidence.js';
import { readClap2Activation } from '../src/music/clap2-active-binding.js';
import { compareActiveClap2Finalists, compareActiveClap2FinalistCohort } from '../src/music/clap2-finalist-runtime.js';
import { observedMidranks, projectClap2CohortRanking, rankingCohortIds } from '../src/music/clap2-cohort-ranking.js';
const blob = (axis: number) => { const b = Buffer.alloc(2560); b.writeFloatLE(1, axis * 4); return b; };
const header = { generation_id: CLAP2_GENERATION, manifest_json: JSON.stringify({ model: {
  repo: 'laion/clap2-medium-audioxl-s1B', revision: '8e299e83c08a291711490105e82a345abadb5cdb',
  checkpoint_sha256: '126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225', dimension: 640, dtype: 'float32',
} }), provenance_json: JSON.stringify({ layout_version: 1, vector_encoding: 'float32-little-endian', status: 'inactive-staging-only' }) };
function row(id: string, axes: number[], identity: number, short = false): FinalistSnapshot['rows'][number] {
  return { id, recording: { id, library: 'fixture', historical_state: 'complete', source_device_id: '1', source_file_id: '2', source_size_bytes: '3', source_mtime_ns: '4', source_frames: short ? 50 : 1000, sample_rate_hz: 10, source_channels: 2, identity_f32le: blob(identity) },
    windows: (short ? [0,0,0,0,0] : [0,150,450,750,900]).map((start, ordinal) => ({ ordinal, start_frame: start, end_frame: start + (short ? 50 : 100), raw_norm: 2, rms_linear: .01 * ordinal, vector_f32le: blob(axes[ordinal]) })) };
}
const snap = (rows: FinalistSnapshot['rows']): FinalistSnapshot => ({ generation: CLAP2_GENERATION, header, rows });
const outgoing = row('prev', [0,0,0,0,1], 0);
const a = row('a', [1,2,2,2,2], 2);
const b = row('b', [0,0,0,0,0], 0);
test('identity and outgoing finish to candidate start remain distinct; candidate order stays unchanged', () => {
  const p = projectClap2Finalists(snap([b,a,outgoing]), ['b','a'], 'prev')!;
  assert.deepEqual(p.candidates.map(r => r.id), ['b','a']);
  assert.equal(p.candidates[0].predecessor_identity_cosine, 1);
  assert.equal(p.candidates[0].predecessor_finish_to_start_cosine, 0);
  assert.equal(p.candidates[1].predecessor_identity_cosine, 0);
  assert.equal(p.candidates[1].predecessor_finish_to_start_cosine, 1);
  assert.equal(p.candidates[1].sampled_development?.nonoverlapping_pair_cosines.length, 10);
  assert.equal(p.candidates[1].sampled_development?.sampled_frames, 500);
  assert.equal(p.candidates[1].sampled_development?.nonoverlapping_pair_cosines[0].cosine, 0);
  assert.ok(!JSON.stringify(p).includes('source_file_id'));
  assert.ok(!JSON.stringify(p).includes('vector_f32le'));
});
test('coincident windows are not five independent observations; no invented development', () => {
  const short = row('short', [0,0,0,0,0], 0, true);
  const p = projectClap2Finalists(snap([short]), ['short'])!;
  assert.equal(p.candidates[0].sampled_development?.distinct_intervals, 1);
  assert.equal(p.candidates[0].sampled_development?.sampled_frames, 50);
  assert.deepEqual(p.candidates[0].sampled_development?.nonoverlapping_pair_cosines, []);
  assert.equal(p.candidates[0].predecessor_finish_to_start_cosine, null);
});
test('missing, historical unavailable and corrupt recordings are explicit, not zero scores', () => {
  const unavailable = row('unavailable',[0,0,0,0,0],0);
  unavailable.recording!.historical_state = 'unreadable'; unavailable.recording!.identity_f32le = null; unavailable.windows = [];
  const bad = row('bad',[0,0,0,0,0],0); bad.windows[0].vector_f32le = Buffer.alloc(2560);
  const p = projectClap2Finalists(snap([{id:'unknown',windows:[]},unavailable,bad,{id:'prev',windows:[]}]), ['unknown','unavailable','bad'], 'prev')!;
  assert.deepEqual(p.candidates, [{id:'unknown',status:'unknown'},{id:'unavailable',status:'historical-unavailable'},{id:'bad',status:'invalid'}]);
  assert.equal(p.predecessor_status,'unknown');
});
test('wrong generation, wrong ID order and duplicate candidates cannot yield evidence', () => {
  assert.equal(projectClap2Finalists({...snap([a]),generation:'legacy'},['a']),null);
  assert.equal(projectClap2Finalists(snap([b,a]),['a','b']),null);
  assert.equal(projectClap2Finalists(snap([a]),['a','a']),null);
  assert.throws(() => projectClap2Finalists({...snap([a]),header:{...header,manifest_json:'{}'}},['a']),/Incompatible/);
});
test('self predecessor does not report a transition', () => {
  const p = projectClap2Finalists(snap([a]),['a'],'a')!;
  assert.equal(p.candidates[0].predecessor_identity_cosine,null);
  assert.equal(p.candidates[0].predecessor_finish_to_start_cosine,null);
});

const binding = (token = 'token') => ({ path: '/scratch/fixture.db', generation: CLAP2_GENERATION, activationToken: token, token: JSON.stringify(['nonce',token]) });
test('imported tables alone do not enable CLAP2; explicit compatible activation and handle required', () => {
  const row = { generation_id: CLAP2_GENERATION, matched_generation: CLAP2_GENERATION, activation_token: 'token' };
  const fixture = (value: unknown, name='/scratch/fixture.db') => ({name,prepare:()=>({get:()=>value})});
  assert.equal(readClap2Activation(fixture(undefined),'nonce'),null);
  assert.equal(readClap2Activation(fixture({...row,generation_id:'legacy'}),'nonce'),null);
  assert.equal(readClap2Activation(fixture(row,':memory:'),'nonce'),null);
  assert.equal(readClap2Activation({name:'/scratch/fixture.db',prepare:()=>{throw new Error('no table');}},'nonce'),null);
  assert.deepEqual(readClap2Activation(fixture(row),'nonce'),binding());
});
test('runtime requests exact cohort once, with no read on inactive and no result on token change', async () => {
  let reads = 0;
  const query = async (_: ReturnType<typeof binding>, ids: string[], timeout: number) => {
    reads++; assert.deepEqual(ids,['a','b','prev']); assert.equal(timeout,750); return snap([a,b,outgoing]);
  };
  assert.equal(await compareActiveClap2Finalists(['a','b'],'prev',()=>null,query),null);
  assert.equal(reads,0);
  const result=await compareActiveClap2Finalists(['a','b'],'prev',()=>binding(),query);
  assert.equal(result?.candidates.length,2); assert.equal(reads,1);
  let calls=0;
  assert.equal(await compareActiveClap2Finalists(['a','b'],'prev',()=>binding(++calls===1?'old':'new'),query),null);
  assert.equal(reads,2);
});
test('bad cohort or worker failure is unavailable without modifying legacy evidence',async()=>{
  const fail=async()=>{throw new Error('read failed');};
  assert.equal(await compareActiveClap2Finalists(['a','a'],'prev',()=>binding(),fail),null);
  assert.equal(await compareActiveClap2Finalists(['a','b'],'prev',()=>binding(),fail),null);
  assert.equal(await compareActiveClap2Finalists(['a','b'],'prev',()=>binding(),async()=>null),null);
});

test('relative ranks handle ties, missing values and single observations without inventing certainty',()=>{
  assert.deepEqual(observedMidranks([1,0,1,null],true),{observed:3,ranks:[2/3,1/6,2/3,null]});
  assert.deepEqual(observedMidranks([1,0,1,null],false),{observed:3,ranks:[1/3,5/6,1/3,null]});
  assert.deepEqual(observedMidranks([0,null],true),{observed:1,ranks:[null,null]});
});
test('cohort separates identity, boundary and novelty, with a shared distinct history denominator',()=>{
  const history=row('earlier',[0,0,0,0,0],0);
  const p=projectClap2CohortRanking(snap([a,b,outgoing,history]),['a','b'],'prev',['prev','prev','earlier'])!;
  assert.deepEqual(p.observed_counts,{identity:2,boundary:2,novelty:2});
  assert.equal(p.recent_distinct_observed,2);
  assert.deepEqual(p.candidates.map(r=>[r.id,r.identity_similarity_midrank,r.boundary_similarity_midrank,r.novelty_midrank]),[['a',.25,.75,.75],['b',.75,.25,.25]]);
  assert.equal(p.candidates[0].max_recent_identity_cosine,0);
  assert.equal(p.candidates[1].max_recent_identity_cosine,1);
});
test('missing, invalid and self-history comparisons stay unknown; unrelated rows rejected',()=>{
  const p=projectClap2CohortRanking(snap([a,b,outgoing,{id:'missing',windows:[]}]),['a','b'],'prev',['prev','missing'])!;
  assert.equal(p.recent_distinct_requested,2);assert.equal(p.recent_distinct_observed,1);
  assert.equal(p.observed_counts.novelty,0);
  assert.equal(p.candidates[0].novelty_midrank,null);
  const self=projectClap2CohortRanking(snap([a,b,outgoing]),['a','b'],'prev',['a','prev'])!;
  assert.equal(self.candidates[0].max_recent_identity_cosine,null);
  assert.equal(self.candidates[1].novelty_midrank,null); // only one valid peer
  assert.equal(projectClap2CohortRanking(snap([b,a,outgoing]),['a','b'],'prev',[]),null);
  assert.equal(projectClap2CohortRanking({...snap([a,b,outgoing]),generation:'legacy'},['a','b'],'prev',[]),null);
  assert.equal(rankingCohortIds(['a','a'],'prev',[]),null);
});
test('full requested finalist cohort has identical ranks on each page; one read per call',async()=>{
  const earlier=row('earlier',[0,0,0,0,0],0);
  let calls=0;
  const query=async (_:ReturnType<typeof binding>,ids:string[],timeout:number)=>{
    calls++;assert.deepEqual(ids,['a','b','prev','earlier']);assert.equal(timeout,750);
    return snap([a,b,outgoing,earlier]);
  };
  const one=await compareActiveClap2FinalistCohort(['a','b'],['a'],'prev',['prev','earlier'],()=>binding(),query);
  const two=await compareActiveClap2FinalistCohort(['a','b'],['b'],'prev',['prev','earlier'],()=>binding(),query);
  assert.equal(calls,2);assert.equal(one?.cohort_ranking.cohort_count,2);assert.equal(two?.cohort_ranking.cohort_count,2);
  assert.deepEqual(one?.cohort_ranking.observed_counts,two?.cohort_ranking.observed_counts);
  assert.equal(one?.cohort_ranking.candidates[0].boundary_similarity_midrank,.75);
  assert.equal(two?.cohort_ranking.candidates[0].boundary_similarity_midrank,.25);
  assert.equal(one?.candidates.length,1);assert.equal(two?.candidates.length,1);
  assert.ok(!JSON.stringify(one).includes('earlier')); // no private history IDs
});
test('rank runtime rejects invalid pages, inactive generation and changed activation',async()=>{
  let reads=0;
  const query=async()=>{reads++;return snap([a,b,outgoing]);};
  assert.equal(await compareActiveClap2FinalistCohort(['a','b'],['other'],'prev',[],()=>binding(),query),null);
  assert.equal(await compareActiveClap2FinalistCohort(['a','b'],['a'],'prev',[],()=>null,query),null);
  assert.equal(reads,0);
  let bindings=0;
  assert.equal(await compareActiveClap2FinalistCohort(['a','b'],['a'],'prev',[],()=>binding(++bindings===1?'old':'new'),query),null);
  assert.equal(reads,1);
});
