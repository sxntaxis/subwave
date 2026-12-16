// Optional R9 evidence from the exact frozen, measured caption package. This
// is not the retired filesystem-stat adapter: compare against the active
// generation's admitted recording fingerprint, never a guessed media path.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { CLAP2_GENERATION, assertClap2Header, decodeStoredClap2Evidence } from './clap2-generation-store.js';
import { identityCosine } from './clap2-temporal.js';
import type { FinalistSnapshot } from './clap2-finalist-evidence.js';

export const R9_AFFINITY_SHA256 = '64ad714d3a6cbdd1af9c4809b23b858126383515a9f9e1516024b79b649e9f67';
const reportHash = 'daf00d2d4a2b821aeaef4f88b5ca1f5a5e547960b4252aea2697f88753c7c516';
const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\r\n\0]/.test(v);
const draftId = (v: unknown): v is string => typeof v === 'string' && /^F(?:0[1-9]|[1-5][0-9]|6[0-4])$/.test(v) && v !== 'F03';
const decimal = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);
const record = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
export function membershipSha256(ids: ReadonlySet<string>) {
  if (!ids.size || [...ids].some(x => !id(x))) return null;
  return hash([...ids].sort().join('\n')+'\n');
}
interface Score { cosine: number; poolPercentile: number; sourceDeviceId: string; sourceFileId: string; sourceSizeBytes: string; sourceMtimeNs: string }
interface Pool { draftShowId: string; acousticCaption: string; textSha256: string; membershipSha256: string; count: number; scores: Map<string,Score>; missing: Set<string> }
interface BoundPool extends Pool { showId: string; playlistId: string; captionVector?: Float32Array }
export interface CaptionContext { showId: string; playlistId: string; pool: BoundPool; effectiveIds: ReadonlySet<string>; frozenMembership?: boolean }
export interface CaptionShow { id: string; playlistIds: readonly string[]; playlistStrict: boolean }

// Pure validation seam. The actual file loader below additionally verifies
// every byte of the authored offline asset before parsing. Binding document
// is private operator input from R9's verified go-live journal, not inferred.
export function parseCaptionBindings(raw: unknown, mapping: unknown): Map<string, BoundPool> | null {
  const asset = record(raw), bind = record(mapping), model = record(asset?.model), sources = record(asset?.sources);
  if (asset?.format !== 'r9-clap2-caption-affinity-offline-v1' || asset.status !== 'offline_unbound_not_runtime_authorized' ||
      model?.repo !== 'laion/clap2-medium-audioxl-s1B' || model.revision !== '8e299e83c08a291711490105e82a345abadb5cdb' ||
      model.checkpoint_sha256 !== '126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225' || model.dimension !== 640 || model.dtype !== 'float32' ||
      sources?.['MUSICAL_ATLAS_CATALOGUE_V1_REPORT.zip'] !== reportHash ||
      !Array.isArray(asset.pools) || !Array.isArray(asset.rows) || !Array.isArray(asset.missing) ||
      bind?.format !== 'r9-clap2-caption-bindings-v1' || bind.generation !== CLAP2_GENERATION || bind.affinitySha256 !== R9_AFFINITY_SHA256 || !Array.isArray(bind.shows)) return null;
  const pools = new Map<string,Pool>();
  for (const value of asset.pools) {
    const p = record(value);
    if (!p || !draftId(p.draftShowId) || pools.has(p.draftShowId) || typeof p.acousticCaption !== 'string' || !p.acousticCaption.trim() ||
        p.textSha256 !== hash(p.acousticCaption) || typeof p.membershipSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.membershipSha256) ||
        typeof p.trackCount !== 'number' || !Number.isSafeInteger(p.trackCount) || p.trackCount < 1) return null;
    pools.set(p.draftShowId,{draftShowId:p.draftShowId,acousticCaption:p.acousticCaption,textSha256:p.textSha256,membershipSha256:p.membershipSha256,count:p.trackCount,scores:new Map(),missing:new Set()});
  }
  for (const value of asset.rows) {
    const r = record(value), p = typeof r?.draftShowId === 'string' ? pools.get(r.draftShowId) : undefined;
    if (!r || !p || !id(r.trackId) || p.scores.has(r.trackId) || typeof r.cosine !== 'number' || !Number.isFinite(r.cosine) || Math.abs(r.cosine)>1 ||
        typeof r.poolPercentile !== 'number' || !Number.isFinite(r.poolPercentile) || r.poolPercentile<0 || r.poolPercentile>1 ||
        !decimal(r.sourceDeviceId) || !decimal(r.sourceFileId) || !decimal(r.sourceSizeBytes) || !decimal(r.sourceMtimeNs)) return null;
    p.scores.set(r.trackId,{cosine:r.cosine,poolPercentile:r.poolPercentile,sourceDeviceId:r.sourceDeviceId,sourceFileId:r.sourceFileId,sourceSizeBytes:r.sourceSizeBytes,sourceMtimeNs:r.sourceMtimeNs});
  }
  for (const value of asset.missing) {
    const r=record(value), p=typeof r?.draftShowId === 'string' ? pools.get(r.draftShowId) : undefined;
    if (!r || !p || !id(r.trackId) || r.state!=='unreadable' || p.scores.has(r.trackId) || p.missing.has(r.trackId)) return null;
    p.missing.add(r.trackId);
  }
  for (const p of pools.values()) {
    const members = new Set([...p.scores.keys(),...p.missing]);
    if (members.size!==p.count || membershipSha256(members)!==p.membershipSha256) return null;
  }
  const out=new Map<string,BoundPool>(), usedPlaylists=new Set<string>(), usedDrafts=new Set<string>();
  for (const value of bind.shows) {
    const b=record(value), p=typeof b?.draftShowId === 'string' ? pools.get(b.draftShowId) : undefined;
    if (!b || !p || !id(b.showId) || b.showId!==`s_r9_${p.draftShowId.toLowerCase()}` || !id(b.playlistId) ||
        b.membershipSha256!==p.membershipSha256 || b.textSha256!==p.textSha256 || out.has(b.showId) || usedPlaylists.has(b.playlistId) || usedDrafts.has(p.draftShowId)) return null;
    out.set(b.showId,{...p,showId:b.showId,playlistId:b.playlistId}); usedPlaylists.add(b.playlistId); usedDrafts.add(p.draftShowId);
  }
  // Never partially activate a package whose binding was interrupted.
  return out.size===pools.size && pools.size>0 ? out : null;
}

export function bindCaptionContext(pools: ReadonlyMap<string,BoundPool>, show: CaptionShow, rawIds: ReadonlySet<string>, effectiveIds: ReadonlySet<string>): CaptionContext|null {
  const p=pools.get(show.id);
  if (!p || !show.playlistStrict || show.playlistIds.length!==1 || show.playlistIds[0]!==p.playlistId ||
      !effectiveIds.size || [...effectiveIds].some(x=>!rawIds.has(x))) return null;
  const frozenMembership=rawIds.size===p.count && membershipSha256(rawIds)===p.membershipSha256;
  if (!frozenMembership && !p.captionVector) return null;
  return {showId:p.showId,playlistId:p.playlistId,pool:p,effectiveIds:new Set(effectiveIds),frozenMembership};
}

export const CAPTION_VECTORS_SHA256='2a736733cd05e972735f692d825abd40f0596b5aecb99c016c51cb726d97ba66';
export function attachCaptionVectors(pools: Map<string,BoundPool>, bytes: Buffer): boolean {
  if(hash(bytes)!==CAPTION_VECTORS_SHA256)return false;
  const parsed=record(JSON.parse(bytes.toString('utf8')));
  if(!parsed)return false;
  const staged=new Map<BoundPool,Float32Array>();
  for(const pool of pools.values()){
    const encoded=parsed[pool.textSha256];
    if(typeof encoded!=='string')return false;
    const raw=Buffer.from(encoded,'base64');
    if(raw.length!==2560)return false;
    const values=new Float32Array(640);
    for(let i=0;i<640;i++)values[i]=raw.readFloatLE(i*4);
    const vector={generation:CLAP2_GENERATION,values};
    if(identityCosine(vector,vector,CLAP2_GENERATION)===null)return false;
    staged.set(pool,values);
  }
  for(const [pool,vector] of staged)pool.captionVector=vector;
  return true;
}
let loading: Promise<Map<string,BoundPool>|null>|undefined;
async function readBounded(path:string, limit:number) {
  const info=await stat(path);
  if (!info.isFile() || info.size>limit) throw new Error('Invalid caption input size');
  const bytes=await readFile(path);
  if (bytes.length>limit) throw new Error('Invalid caption input size');
  return bytes;
}
export function configuredCaptionBindings() {
  const asset=process.env.SUBWAVE_R9_CLAP2_AFFINITY_FILE, mapping=process.env.SUBWAVE_R9_CLAP2_BINDINGS_FILE;
  if (!asset || !mapping || !isAbsolute(asset) || !isAbsolute(mapping)) return Promise.resolve(null);
  return loading ??= (async()=>{
    try {
      const bytes=await readBounded(asset,8*1024*1024);
      if (hash(bytes)!==R9_AFFINITY_SHA256) return null;
      const result=parseCaptionBindings(JSON.parse(bytes.toString('utf8')),JSON.parse((await readBounded(mapping,128*1024)).toString('utf8')));
      if(result?.size!==63)return null;
      const vectorPath=process.env.SUBWAVE_R9_CLAP2_CAPTION_VECTORS;
      if(vectorPath&&isAbsolute(vectorPath)) {
        try { attachCaptionVectors(result,await readBounded(vectorPath,512*1024)); } catch { /* frozen evidence remains valid */ }
      }
      return result;
    } catch {return null;}
  })();
}

// Uses the same active-generation read transaction already made for finalists.
// No additional native query, model call, media read or eligibility change.
export function projectShowCaptionAffinity(snapshot: FinalistSnapshot, pageIds: readonly string[], context: CaptionContext) {
  if (snapshot.generation!==CLAP2_GENERATION || !pageIds.length || pageIds.some(x=>!context.effectiveIds.has(x))) return null;
  assertClap2Header(snapshot.header);
  const provenance=JSON.parse(snapshot.header!.provenance_json);
  if (provenance.report_sha256!==reportHash) return null;
  const rows=new Map(snapshot.rows.map(r=>[r.id,r]));
  const candidates=pageIds.map(id=>{
    const r=rows.get(id), score=context.pool.scores.get(id);
    const evidence=r && decodeStoredClap2Evidence(id,r.recording,r.windows);
    if (evidence?.status!=='available') return {id,cosine:null,frozen_pool_midrank:null};
    const s=evidence.historicalSource;
    const values=context.pool.captionVector;
    const cosine=values?identityCosine(evidence.identity,{generation:CLAP2_GENERATION,values},CLAP2_GENERATION):null;
    if(context.frozenMembership!==false && score && s.deviceId===score.sourceDeviceId && s.fileId===score.sourceFileId && s.sizeBytes===score.sourceSizeBytes && s.mtimeNs===score.sourceMtimeNs && (!values || (cosine!==null && Math.abs(cosine-score.cosine)<=1e-5))) return {id,cosine:score.cosine,frozen_pool_midrank:score.poolPercentile};
    return {id,cosine,frozen_pool_midrank:null};
  });
  return {show_id:context.showId,caption:context.pool.acousticCaption,caption_sha256:context.pool.textSha256,
    reference_pool_count:context.pool.count,reference_scored_count:context.pool.scores.size,
    note:'R9 caption measurement; frozen midrank refers to the originally measured raw playlist and is omitted for changed membership or newly scored identities. With verified caption vectors, new or modified recordings can receive raw affinity from their current admitted identity. Unscored recordings have unknown affinity. Not a probability, membership decision or ranking rule.',candidates};
}
