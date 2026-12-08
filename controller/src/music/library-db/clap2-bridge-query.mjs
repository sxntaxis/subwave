import { CLAP2_ID } from './acoustic-generation.mjs';
import { cosine, prepareLandscapeRead } from './clap2-landscape-query.mjs';
const validId=id=>typeof id==='string'&&id.length>0&&id.length<=256;
const validIds=ids=>Array.isArray(ids)&&ids.length<=100000&&ids.every(validId)&&new Set(ids).size===ids.length;
const byId=(a,b)=>a.id<b.id?-1:a.id>b.id?1:0;
const round=x=>Math.round(x*10000)/10000;
// Midranks calculated once over the same observed cohort; O(n log n).
function midranks(rows,field){
  const sorted=rows.slice().sort((a,b)=>a[field]-b[field]||byId(a,b)),rank=new Map();
  for(let i=0;i<sorted.length;){let j=i+1;while(j<sorted.length&&sorted[j][field]===sorted[i][field])j++;
    for(let k=i;k<j;k++)rank.set(sorted[k].id,sorted.length<2?null:(i+(j-i)/2)/sorted.length);i=j;}
  return rank;
}
function distribution(rows,field){
  const values=rows.map(r=>r[field]).sort((a,b)=>a-b);
  const q=p=>{if(!values.length)return null;const x=(values.length-1)*p,i=Math.floor(x);return round(values[i]+(values[Math.ceil(x)]-values[i])*(x-i));};
  return {min:q(0),p10:q(.1),median:q(.5),p90:q(.9),max:q(1)};
}
function summary(rows){
  const a=midranks(rows,'from'),b=midranks(rows,'to');
  const ranked=rows.map(r=>({...r,from_rank:a.get(r.id),to_rank:b.get(r.id),balance:rows.length<2?null:Math.min(a.get(r.id),b.get(r.id))}));
  ranked.sort((a,b)=>b.balance-a.balance||(b.from_rank+b.to_rank)-(a.from_rank+a.to_rank)||byId(a,b));
  return {observed:rows.length,from_distribution:distribution(rows,'from'),to_distribution:distribution(rows,'to'),examples:ranked.slice(0,3).map(r=>({id:r.id,from_cosine:round(r.from),to_cosine:round(r.to),
    from_midrank:r.from_rank===null?null:round(r.from_rank),to_midrank:r.to_rank===null?null:round(r.to_rank),balanced_midrank:r.balance===null?null:round(r.balance),...(r.intervals?{intervals:r.intervals}:{})}))};
}
// Two explicit acoustic anchors. "Boundary" uses actual endpoints. "Development"
// only admits disjoint ordered observations. No mean-only shortlist, hard score
// threshold, genre inference or queue authority.
export function scoreBridgeRecording(r,from,to){
  if(r.status!=='available'||from.status!=='available'||to.status!=='available')return null;
  const a=from.windows[4].embedding,b=to.windows[0].embedding,w=r.windows;
  const first=w.map(x=>cosine(a,x.embedding)),second=w.map(x=>cosine(x.embedding,b));
  let best=null;
  for(let i=0;i<5;i++)for(let j=i+1;j<5;j++){
    if(w[i].end>w[j].start)continue;
    const score=Math.min(first[i],second[j]);
    if(!best||score>best.score)best={score,from:first[i],to:second[j],intervals:[{ordinal:i,start_frame:w[i].start,end_frame:w[i].end},{ordinal:j,start_frame:w[j].start,end_frame:w[j].end}]};
  }
  return {boundary:{from:first[0],to:second[4]},development:best?{from:best.from,to:best.to,intervals:best.intervals}:null};
}
// Auto handoff probes are actual upcoming recordings selected by the distribution
// of their opening affinity to the last verified start's recording end. They are
// NOT acoustic cluster centroids or predicted future selections.
export function discoverBridgeLandscape(job,read){
  if(!validIds(job.ids)||!validIds(job.targetIds)||!validId(job.fromId)||!job.targetIds.length||
    (job.toId!==undefined&&(!validId(job.toId)||!job.targetIds.includes(job.toId)||job.toId===job.fromId)))throw new Error('invalid bridge scopes');
  const from=read(job.fromId);if(from.status!=='available')return null;
  const possible=[];
  for(const id of job.targetIds){if(id===job.fromId)continue;const r=read(id);if(r.status==='available')possible.push({id,similarity:cosine(from.windows[4].embedding,r.windows[0].embedding)});}
  if(!possible.length)return null;
  possible.sort((a,b)=>b.similarity-a.similarity||byId(a,b));
  const anchors=job.toId?[{...possible.find(p=>p.id===job.toId),kind:'explicit'}]:[{...possible[0],kind:'closest_opening'}, {...possible[Math.floor(possible.length/2)],kind:'median_opening_affinity'}];
  const targets=anchors.filter((a,i)=>a.id&&anchors.findIndex(x=>x.id===a.id)===i).map(a=>({...a,recording:read(a.id),boundary:[],development:[],excluded:0}));
  if(!targets.length||targets.some(t=>t.recording.status!=='available'))return null;
  let covered=0;
  for(const id of job.ids){
    const r=read(id);if(r.status==='available')covered++;
    for(const t of targets){if(id===job.fromId||id===t.id){t.excluded++;continue;}
      const s=scoreBridgeRecording(r,from,t.recording);if(!s)continue;
      t.boundary.push({id,...s.boundary});if(s.development)t.development.push({id,...s.development});}
  }
  return {generation:CLAP2_ID,recordings:job.ids.length,covered,target_recordings:job.targetIds.length,target_covered:possible.length,target_excluded_predecessor:Number(job.targetIds.includes(job.fromId)),
    targets:targets.map(t=>({id:t.id,kind:t.kind,direct_cosine:round(t.similarity),excluded_anchor_ids:t.excluded,
      boundary:summary(t.boundary),development:summary(t.development)})),
    note:'Read-only scoped bridge examples, not reservations. Target probes are actual supplied target-cohort openings, closest and median relative to the predecessor end, or an explicit target. Balanced midrank is the weaker of two relative cosine ranks among observed candidates for that target and mode; not a probability or transition quality. Ordered development uses only disjoint sampled intervals, not a continuous trajectory. No mixing, key, tempo or energy guarantee. Missing evidence is excluded. A singleton has no relative rank; the target coverage excludes the predecessor itself.'};
}
export function queryBridgeLandscape(db,job){
  return db.transaction(()=>discoverBridgeLandscape(job,prepareLandscapeRead(db,job)))();
}
