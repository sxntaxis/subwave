import { createHash } from 'node:crypto';
import { CLAP2_ID, acousticGeneration } from './acoustic-generation.mjs';
export const ATLAS_INDEX_SHA = 'feff1de521c507e3cba4dceca8812c550ce75a7de8396c349a391210c2da6213';
export const ATLAS_PROBES_SHA='d82cd811a7c9840ea41735a625b324c7e3dada525f02d924372fdd845e45474a';
const MEANS_SHA='fb1b72eee7d7bb250826b06c9f4290641fef4796f02530d2779b0f0d93a19f9e';
const TEXT_SHA='607f5250e8db03659298cc4a96889c5eb3c9c2cd2158c8d70c2ce3c74f41b5d1';
const scopesAllowed=new Set(['configured','currentDiscovery','hardPolicyCeiling','upcoming']);
const kinds=new Set(['maest_style','taxonomy_hypothesis','audioset_class','published_tag','catalogue_metadata','caption_attribute']);
const round=x=>Math.round(x*10000)/10000;
// The calibrated tail is relative to each concept's frozen catalogue score
// distribution. Counts can overlap and are not estimates of true label prevalence.
export function summarizeAtlasScopes(scopes,concepts,baselineCount,read){
  const k=concepts.length;
  if(!k||!Number.isSafeInteger(baselineCount)||baselineCount<=0)throw new Error('invalid Atlas baseline');
  const scopeEntries=Object.entries(scopes);
  if(scopeEntries.length>4||scopeEntries.some(([name,ids])=>!scopesAllowed.has(name)||!Array.isArray(ids)||ids.length>100000||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id||id.length>256)))throw new Error('invalid Atlas scope');
  const totals=scopeEntries.map(([name,ids])=>({name,recordings:ids.length,covered:0,counts:new Uint32Array(k)}));
  const union=new Map();
  scopeEntries.forEach(([,ids],s)=>{for(const id of ids){const mask=union.get(id)??0;union.set(id,mask|(1<<s));}});
  for(const [id,mask] of union){
    const bits=read(id);
    if(!(bits instanceof Uint8Array)||bits.length!==Math.ceil(k/8)||(k%8&&bits[bits.length-1]>>(k%8)))continue;
    const targets=totals.filter((_,i)=>mask&(1<<i));
    for(const t of targets)t.covered++;
    for(let i=0;i<bits.length;i++){
      let byte=bits[i];
      while(byte){const bit=31-Math.clz32(byte&-byte);const ordinal=i*8+bit;for(const t of targets)t.counts[ordinal]++;byte&=byte-1;}
    }
  }
  /** @type {Record<string, {recordings:number, covered:number, missing_or_changed:number, enriched_axes:Record<string, any[]>}>} */
  const results={};
  for(const t of totals){
    const byAxis=new Map();
    if(t.covered)for(let i=0;i<k;i++){
      const c=concepts[i],count=t.counts[i],fraction=count/t.covered,baseline=c.baseline_count/baselineCount;
      // Only positive enrichment; no threshold interpreted as classifier confidence.
      if(!count||fraction<=baseline)continue;
      const value={id:c.id,label:c.label,kind:c.kind,scope:c.scope,variant_count:c.variant_count,tail_count:count,tail_fraction:round(fraction),baseline_tail_fraction:round(baseline),excess_fraction:round(fraction-baseline)};
      const list=byAxis.get(c.axis)??[];list.push(value);byAxis.set(c.axis,list);
    }
    results[t.name]={recordings:t.recordings,covered:t.covered,missing_or_changed:t.recordings-t.covered,
      // Bounded prompt payload; preserve distinct axes, do not rank raw scores across concepts.
      enriched_axes:Object.fromEntries([...byAxis].sort(([a],[b])=>a.localeCompare(b)).map(([axis,rows])=>[axis,rows.sort((a,b)=>b.excess_fraction-a.excess_fraction||b.tail_count-a.tail_count||a.id.localeCompare(b.id)).slice(0,2)]))};
  }
  return results;
}
// The probes are means of distinct unit prompt vectors, NOT unit-normalized.
// Use the immutable frozen thresholds for newly admitted identities. The
// original exact-bit cache takes precedence for matching historical vectors.
export function dynamicAtlasBits(identity, probes, concepts) {
  if (!(identity instanceof Uint8Array) || identity.byteLength!==2560 ||
      !(probes instanceof Float32Array) || probes.length!==concepts.length*640) return null;
  const view=new DataView(identity.buffer,identity.byteOffset,identity.byteLength);
  const v=new Float32Array(640);let norm=0;
  for(let j=0;j<640;j++){v[j]=view.getFloat32(j*4,true);if(!Number.isFinite(v[j]))return null;norm+=v[j]*v[j];}
  if(Math.abs(Math.sqrt(norm)-1)>1e-5)return null;
  const bits=new Uint8Array(Math.ceil(concepts.length/8));
  for(let i=0;i<concepts.length;i++){
    let score=0;const offset=i*640;
    for(let j=0;j<640;j++)score+=v[j]*probes[offset+j];
    if(!Number.isFinite(score)||!Number.isFinite(concepts[i].threshold))return null;
    if(Math.fround(score)>=concepts[i].threshold)bits[i>>3]|=1<<(i%8);
  }
  return bits;
}
function withAtlasRead(db,index,job,fn){
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(job.generation!==CLAP2_ID||active.kind!=='clap2'||active.token!==job.activationToken)throw new Error('inactive Atlas generation');
    const manifest=JSON.parse(index.prepare('SELECT manifest FROM atlas_meta WHERE singleton=1').get().manifest);
    if(manifest.layout!==1||manifest.generation!==CLAP2_ID||manifest.means_sha256!==MEANS_SHA||manifest.members?.['vectors/clap2-medium_atlas_text.npz']!==TEXT_SHA||manifest.method!=='mean_distinct_prompt_cosine_inclusive_p90'||manifest.recordings!==28126||manifest.concepts!==3297)throw new Error('invalid Atlas manifest');
    const concepts=index.prepare('SELECT * FROM atlas_concepts ORDER BY ordinal').all();
    if(concepts.length!==manifest.concepts||concepts.some((c,i)=>c.ordinal!==i||typeof c.id!=='string'||typeof c.label!=='string'||typeof c.axis!=='string'||typeof c.scope!=='string'||!kinds.has(c.kind)||!Number.isFinite(c.threshold)||!Number.isSafeInteger(c.variant_count)||c.variant_count<1||!Number.isSafeInteger(c.baseline_count)||c.baseline_count<1||c.baseline_count>manifest.recordings))throw new Error('invalid concepts');
    const live=db.prepare("SELECT identity_f32le FROM clap2_recordings WHERE id=? AND historical_state='complete' AND EXISTS(SELECT 1 FROM tracks WHERE tracks.id=clap2_recordings.id)");
    const cached=index.prepare('SELECT identity_sha256,tail_bits FROM atlas_recordings WHERE id=?');
    const read=id=>{
      const r=live.get(id), a=cached.get(id);
      if (!(r?.identity_f32le instanceof Uint8Array)||r.identity_f32le.byteLength!==2560)return null;
      if(a&&createHash('sha256').update(r.identity_f32le).digest('hex')===a.identity_sha256)return a.tail_bits;
      return dynamicAtlasBits(r.identity_f32le,job.probes,concepts);
    };
    return fn(concepts,manifest.recordings,read);
  })();
}
export function queryAtlasLandscape(db,index,job){
  return withAtlasRead(db,index,job,(concepts,baselineCount,read)=>{
    const scopes=summarizeAtlasScopes(job.scopes,concepts,baselineCount,read);
    return {generation:CLAP2_ID,baseline_recordings:baselineCount,concepts:concepts.length,scopes,
      note:'Frozen Atlas retrieval probes, not validated labels. Tail = average distinct prompt cosine at or above that concept’s frozen catalogue 90th-percentile threshold; ties included. Fractions use only covered identities; enrichment is descriptive, not statistical significance. Each axis lists at most two positive enrichments. New or changed admitted identities can be scored against the same frozen thresholds when the verified probe asset is available; uncached scores use Float32-rounded dot products and may differ at numerical threshold boundaries. Unscored identities are unknown, not negative. Taxonomy probes may be compound or contextual; no claim of actual instrumentation, genre, emotion or energy.'};
  });
}
// Exact IDs or unambiguous labels only. Ambiguous discovery returns a bounded
// dictionary rather than silently choosing a different musical concept.
export function inspectAtlasConcepts(ids,terms,concepts,baselineCount,read){
  if(!Array.isArray(ids)||ids.length>100000||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!id||id.length>256)||!Array.isArray(terms)||terms.length<1||terms.length>3||terms.some(t=>typeof t!=='string'||!t.trim()||t.length>160))throw new Error('invalid concept query');
  const selected=[],unresolved=[];
  const describe=c=>({id:c.id,label:c.label,axis:c.axis,kind:c.kind,scope:c.scope});
  for(const term of terms){
    const q=term.trim().toLowerCase();
    const exactId=concepts.find(c=>c.id===term.trim());
    const exact=exactId?[exactId]:concepts.filter(c=>c.label.toLowerCase()===q);
    if(exact.length===1){selected.push(exact[0]);continue;}
    const matches=exact.length?exact:concepts.filter(c=>c.label.toLowerCase().includes(q));
    unresolved.push({term,total_matches:matches.length,choices:matches.slice(0,12).map(describe)});
  }
  if(unresolved.length)return {status:'resolve_concepts',unresolved,note:'Use an exact concept ID from the choices. No match is not evidence of absent music.'};
  const unique=[...new Map(selected.map(c=>[c.id,c])).values()];
  const ordinals=unique.map(c=>concepts.indexOf(c));
  const counts=unique.map(()=>0);let covered=0,intersection=0;
  for(const id of ids){
    const bits=read(id),k=concepts.length;
    if(!(bits instanceof Uint8Array)||bits.length!==Math.ceil(k/8)||(k%8&&bits[bits.length-1]>>(k%8)))continue;
    covered++;let all=true;
    for(let i=0;i<ordinals.length;i++){const n=ordinals[i];if(bits[n>>3]&(1<<(n%8)))counts[i]++;else all=false;}
    if(all)intersection++;
  }
  return {status:'available',recordings:ids.length,covered,missing_or_changed:ids.length-covered,
    concepts:unique.map((c,i)=>({...describe(c),tail_count:counts[i],tail_fraction:covered?round(counts[i]/covered):null,baseline_tail_fraction:round(c.baseline_count/baselineCount)})),
    intersection_count:intersection,intersection_fraction:covered?round(intersection/covered):null,
    note:'Intersection of high-affinity tails against the frozen catalogue thresholds. Not verified labels, classifier probabilities, or guaranteed selectable tracks. Missing identities are unknown; no coverage means no fraction.'};
}
export function queryAtlasConcepts(db,index,job){
  if(!scopesAllowed.has(job.scope))throw new Error('invalid scope');
  return withAtlasRead(db,index,job,(concepts,baselineCount,read)=>({generation:CLAP2_ID,scope:job.scope,...inspectAtlasConcepts(job.ids,job.terms,concepts,baselineCount,read)}));
}
