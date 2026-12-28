import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import type { FinalistSnapshot } from '../src/music/clap2-finalist-evidence.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.STATE_DIR = mkdtempSync(join(tmpdir(), 'mi-continuity-'));
process.env.SUBWAVE_PICKER_AUDIT = '0';
const { prepareContinuitySlate, withContinuityFixtureForTest } = await import('../src/music/continuity-runtime.js');
const { buildPickerTools } = await import('../src/llm/internal/tools/picker/index.js');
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

const binding = () => ({path:'/scratch/test.db',generation:CLAP2_GENERATION,activationToken:'fixture',token:'fixture'});
const songs = Array.from({length:198},(_,i)=>({id:`id${i}`,title:`Title ${i}`,artist:`Artist ${i}`}));
const previous={id:'prev',title:'Previous',artist:'Previous artist'};
const unavailable = async () => ({status:'unavailable' as const,profiles:new Map(),incomplete:0,failures:{}});
const makeIO = () => ({
  binding, analysis: () => ({bpm:null,key:null,keyStart:null,keyEnd:null}),
  aired: () => ({byId:new Map<string,number>(),byKey:new Map<string,number>()}),
  profiles: unavailable,
  snapshot: async (_b:ReturnType<typeof binding>,ids:string[],_timeout:number,_mode?:string) =>
    snap(ids.map(id=>row(id,Array(5).fill(id==='prev'||id==='id197'?0:1),id==='prev'||id==='id197'?0:1))),
});
test('runtime reads full exact-ID cohort, ranks late entry, and offers only the prepared slate', async () => {
  const io=makeIO();
  let requested:string[]=[]; let detail:string[]=[];
  const original=io.snapshot;
  io.snapshot=async (b,ids,timeout,mode)=>{requested=ids; assert.equal(mode,'continuity'); return original(b,ids,timeout,mode);};
  // Capture the required second-stage exact-ID invocation, even on unavailable evidence.
  const slate=await withContinuityFixtureForTest({...io,profiles:async ids=>{detail=[...ids];return unavailable();}},
    ()=>prepareContinuitySlate([...songs,previous,songs[0]],previous,'hold'));
  assert.deepEqual(requested,['prev',...songs.map(t=>t.id)]);
  assert.equal(detail.length,97); assert.equal(detail[0],'prev');
  assert.equal(slate.length,64); assert.equal(slate[0].id,'id197');
  assert.equal(slate[0].continuity_evidence.fullCohortCount,198);
  assert.equal(slate[0].continuity_evidence.clap2Status,'available');
  assert.equal(slate[0].continuity_evidence.essentiaStatus,'unavailable');
  assert.equal(slate[0].continuity_evidence.axes.arousalDelta,null);
  const {tools,seen}=buildPickerTools({playlistTracks:songs,playlistLock:new Set(songs.map(t=>t.id)),continuitySlate:slate});
  assert.ok(Object.keys(tools).every(name=>['showPlaylistTracks','compareMusicalCandidates','inspectRecentMusicalArc'].includes(name)));
  const output=await (tools.showPlaylistTracks as any).execute({}, {toolCallId:'fixture',messages:[]});
  assert.deepEqual(output,slate); assert.deepEqual([...seen.keys()],slate.map(t=>t.id));
});
test('no predecessor: no acoustic lookup and no fabricated seam',async()=>{
  const io=makeIO();
  const result=await withContinuityFixtureForTest({...io,snapshot:async()=>{assert.fail('unexpected snapshot');},profiles:async()=>{assert.fail('unexpected detail');}},
    ()=>prepareContinuitySlate(songs.slice(0,2),null,'hold'));
  assert.equal(result.length,2);
  assert.equal(result[0].continuity_evidence.predecessorId,null);
  assert.equal(result[0].continuity_evidence.clap2Status,'no_predecessor');
  assert.equal(result[0].continuity_evidence.score,null);
});
test('generation changes during detail read invalidate the prepared slate',async()=>{
  let changed=false;
  const io=makeIO();
  const result=await withContinuityFixtureForTest({...io,binding:()=>({...binding(),token:changed?'changed':'fixture'}),profiles:async()=>{changed=true;return unavailable();}},
    ()=>prepareContinuitySlate(songs.slice(0,2),previous,'hold'));
  assert.deepEqual(result,[]);
});

test('ordinary Pool path presents the ranked strict slate and provider failure chooses its first candidate', async()=>{
  const picker=await import('../src/music/picker.js');
  const library=await import('../src/music/library.js');
  const before=process.env.SUBWAVE_CONTINUITY_V1;
  process.env.SUBWAVE_CONTINUITY_V1='1';
  const queue={current:null,history:[],recentlyPlayed:()=>({ids:new Set(),keys:new Set()}),
    queuedIds:()=>new Set(['id1']),recentArtistsSince:()=>new Set(),neighbourArtistRoots:()=>new Set(),recentAlbumKeys:()=>new Set(),
    recentlyPlayedByCount:()=>({ids:new Set(['id2']),keys:new Set()}),log:()=>{}};
  const show={id:'fixture',name:'fixture',playlistIds:['p'],playlistStrict:true,filtersStrict:false};
  let offered:any[]=[];
  try {
    const result=await withContinuityFixtureForTest(makeIO(),()=>picker.withPoolPickerFixtureForTest({
      strictPlaylists:{anchor:{pool:{tracks:songs,ids:new Set(songs.map(t=>t.id)),names:['fixture']},requested:1,resolved:1},
        exclusion:{ids:new Set(['id3']),requested:1,resolved:1}},
      pick:async args=>{offered=args.candidates;throw new Error('fixture quota exhausted');},
    },()=>picker.pickViaPool(queue,{activeShow:show,dominantMood:null},null,null,{},previous)));
    assert.equal(offered.length,64); assert.equal(offered[0].id,'id197');
    assert.ok(offered.every(t=>t.continuity_evidence.fullCohortCount===195));
    assert.ok(!offered.some(t=>['id1','id2','id3'].includes(t.id)));
    assert.equal(result?.song.id,offered[0].id);
    assert.equal(result?.decisionPath,'pool_fallback_llm_error');
  } finally {
    if(before===undefined) delete process.env.SUBWAVE_CONTINUITY_V1; else process.env.SUBWAVE_CONTINUITY_V1=before;
    library.shutdown();
  }
});
