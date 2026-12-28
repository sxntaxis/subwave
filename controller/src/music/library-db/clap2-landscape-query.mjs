// Full observed cohort, one recording at a time. No raw vectors or IDs leave
// the worker. Descriptive statistics only, no ranking or inferred energy.
import { CLAP2_ID, acousticGeneration } from './acoustic-generation.mjs';
import { queryArousalContrast } from './clap2-arousal-query.mjs';
const DIM=640;
const positive=x=>Number.isSafeInteger(x)&&x>0;
const roundEven=x=>{const lo=Math.floor(x);return x-lo===0.5?lo+lo%2:Math.round(x);};
function vector(blob){
  if(!(blob instanceof Uint8Array)||blob.byteLength!==DIM*4)return null;
  const view=new DataView(blob.buffer,blob.byteOffset,blob.byteLength),v=new Float32Array(DIM);
  let norm=0;
  for(let i=0;i<DIM;i++){const x=view.getFloat32(i*4,true);if(!Number.isFinite(x))return null;v[i]=x;norm+=x*x;}
  return Math.abs(Math.sqrt(norm)-1)<=1e-5?{v,norm}:null;
}
export function cosine(a,b){let dot=0;for(let i=0;i<DIM;i++)dot+=a.v[i]*b.v[i];return Math.max(-1,Math.min(1,dot/Math.sqrt(a.norm*b.norm)));}
export function decodeLandscapeRecording(id,r,windows){
  if(!r)return {status:'unknown'};
  if(r.id!==id)return {status:'invalid'};
  if(r.historical_state==='unreadable')return {status:!windows.length&&r.identity_f32le===null?'historical_unavailable':'invalid'};
  if(r.historical_state!=='complete'||!r.library||![r.source_device_id,r.source_file_id,r.source_size_bytes,r.source_mtime_ns].every(x=>typeof x==='string'&&/^\d+$/.test(x))||
    !positive(r.source_frames)||!positive(r.sample_rate_hz)||!positive(r.source_channels)||windows.length!==5)return {status:'invalid'};
  const width=Math.min(r.source_frames,10*r.sample_rate_hz),last=r.source_frames-width;
  if(!positive(width))return {status:'invalid'};
  const starts=[0,...[.2,.5,.8].map(f=>Math.max(0,Math.min(last,roundEven(f*r.source_frames-width/2)))),last];
  const identity=vector(r.identity_f32le),decoded=[];
  if(!identity)return {status:'invalid'};
  for(let i=0;i<5;i++){
    const w=windows[i],embedding=vector(w.vector_f32le);
    if(!embedding||w.ordinal!==i||w.start_frame!==starts[i]||w.end_frame!==starts[i]+width||!Number.isFinite(w.raw_norm)||w.raw_norm<=0||!Number.isFinite(w.rms_linear)||w.rms_linear<0)return {status:'invalid'};
    decoded.push({start:w.start_frame,end:w.end_frame,rms:w.rms_linear,embedding});
  }
  return {status:'available',identity,windows:decoded,frames:r.source_frames};
}
function dist(values){
  values.sort((a,b)=>a-b);
  const q=p=>{if(!values.length)return null;const x=(values.length-1)*p,i=Math.floor(x);return Math.round((values[i]+(values[Math.ceil(x)]-values[i])*(x-i))*10000)/10000;};
  return {covered:values.length,min:q(0),p10:q(.1),median:q(.5),p90:q(.9),max:q(1)};
}
/** @param {readonly string[]} ids @param {(id:string)=>any} read @param {string|null} predecessorId */
export function summarizeAcousticCohort(ids,read,predecessorId=null){
  const count={available:0,historical_unavailable:0,unknown:0,invalid:0};
  const arrays={sampled_fraction:[],distinct_intervals:[],mean_nonoverlap_cosine:[],minimum_nonoverlap_cosine:[],start_finish_nonoverlap_cosine:[],
    predecessor_identity_cosine:[],predecessor_finish_start_cosine:[]};
  const predecessor=predecessorId?read(predecessorId):null;
  let noNonoverlap=0;
  for(const id of ids){
    const r=read(id);count[r.status]++;
    if(r.status!=='available')continue;
    const w=r.windows;
    let end=0,frames=0;
    for(const x of w){frames+=Math.max(0,x.end-Math.max(end,x.start));end=Math.max(end,x.end);}
    arrays.sampled_fraction.push(frames/r.frames);
    arrays.distinct_intervals.push(new Set(w.map(x=>`${x.start}:${x.end}`)).size);
    // Deduplicate coincident intervals (short tracks) before calculating pair statistics.
    const distinct=[...new Map(w.map(x=>[`${x.start}:${x.end}`,x])).values()];
    const pairs=[];
    for(let i=0;i<distinct.length;i++)for(let j=i+1;j<distinct.length;j++)if(distinct[i].end<=distinct[j].start)pairs.push(cosine(distinct[i].embedding,distinct[j].embedding));
    if(pairs.length){arrays.mean_nonoverlap_cosine.push(pairs.reduce((a,b)=>a+b,0)/pairs.length);arrays.minimum_nonoverlap_cosine.push(Math.min(...pairs));}else noNonoverlap++;
    if(w[0].end<=w[4].start)arrays.start_finish_nonoverlap_cosine.push(cosine(w[0].embedding,w[4].embedding));
    if(predecessor?.status==='available'&&id!==predecessorId){arrays.predecessor_identity_cosine.push(cosine(predecessor.identity,r.identity));arrays.predecessor_finish_start_cosine.push(cosine(predecessor.windows[4].embedding,w[0].embedding));}
  }
  return {generation:CLAP2_ID,recordings:ids.length,coverage:count,available_without_nonoverlap:noNonoverlap,
    predecessor_status:predecessor?.status??'not_supplied',distributions:Object.fromEntries(Object.entries(arrays).map(([k,v])=>[k,dist(v)])),
    note:'Full observed cohort, not immediate queue eligibility. Per-recording distributions; lower nonoverlap cosine means greater sampled acoustic difference, not energy or direction. Endpoint values are hypothetical pairs with the latest verified start, not measured overlaps or quality. Sampled fraction is time union, not semantic confidence.'};
}
export function queryAcousticLandscape(db,job){
  if(!Array.isArray(job.ids)||job.ids.length>100000||new Set(job.ids).size!==job.ids.length||job.ids.some(id=>typeof id!=='string'||!id||id.length>256)||
      (job.predecessorId!==null&&(typeof job.predecessorId!=='string'||!job.predecessorId||job.predecessorId.length>256)))throw new Error('invalid cohort');
  return db.transaction(()=>{
    const read=prepareLandscapeRead(db,job);
    const summary=summarizeAcousticCohort([...job.ids].sort(),read,job.predecessorId);
    return {...summary, calibrated_mood_contrast:queryArousalContrast(db,job.ids,job.expectedMoodStamp)};
  })();
}

// Must be called inside the caller's read transaction. Shared admission for
// full-cohort distributions and bridge discovery.
export function prepareLandscapeRead(db,job){
    const active=acousticGeneration(db);
    if(job.generation!==CLAP2_ID||active.kind!=='clap2'||active.token!==job.activationToken)throw new Error('inactive generation');
    const h=db.prepare('SELECT manifest_json,provenance_json FROM clap2_generation WHERE singleton=1').get();
    const model=JSON.parse(h.manifest_json)?.model,p=JSON.parse(h.provenance_json);
    if(model?.repo!=='laion/clap2-medium-audioxl-s1B'||model?.revision!=='8e299e83c08a291711490105e82a345abadb5cdb'||model?.checkpoint_sha256!=='126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225'||model?.dimension!==DIM||model?.dtype!=='float32'||p?.layout_version!==1||p?.vector_encoding!=='float32-little-endian'||p?.status!=='inactive-staging-only')throw new Error('invalid header');
    const r=db.prepare('SELECT * FROM clap2_recordings WHERE id=? AND EXISTS(SELECT 1 FROM tracks WHERE tracks.id=clap2_recordings.id)');
    const w=db.prepare('SELECT * FROM clap2_windows WHERE id=? ORDER BY ordinal LIMIT 6');
    return id=>{const row=r.get(id);return decodeLandscapeRecording(id,row,row?w.all(id):[]);};
}
