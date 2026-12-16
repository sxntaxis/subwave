// Host-only indexed catalogue summaries. No physical media reads, no per-track
// data crosses the socket. This is advisory evidence, not verified airplay or
// per-recording freshness/admission. Existing detailed readers stay unchanged.
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { parentPort, workerData, isMainThread } from 'node:worker_threads';

const SCOPES = ['configured', 'currentDiscovery', 'hardPolicyCeiling', 'upcoming'];
const HEADS = new Map([
  ['deam-msd-musicnn-2:arousal', ['arousal', 1, 9]],
  ['deam-msd-musicnn-2:valence', ['valence', 1, 9]],
  ['danceability-discogs-effnet-1:danceable', ['danceability', 0, 1]],
  ['voice_instrumental-discogs-effnet-1:voice', ['voice', 0, 1]],
  ['timbre-discogs-effnet-1:bright', ['brightness', 0, 1]],
]);
const LABELS = new Map([
  ['mtg_jamendo_moodtheme-discogs-effnet-1', 'mood'],
  ['mtg_jamendo_instrument-discogs-effnet-1', 'instrument'],
]);
export function validLandscapeScopes(scopes) {
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) return false;
  const entries = Object.entries(scopes);
  return entries.length > 0 && entries.length <= 3 && entries.every(([key, ids]) =>
    SCOPES.includes(key) && Array.isArray(ids) && ids.length <= 100000 &&
    ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256) &&
    new Set(ids).size === ids.length);
}
function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
function provenanceMatches(row, hash) {
  try {
    const p = JSON.parse(row.provenance_json);
    return row.code_version === 'essentia-window-v1' && createHash('sha256').update(stableJson(p.models)).digest('hex') === hash &&
      p.sample_rate === 16000 && p.window_policy === 'up to five non-overlapping 10s windows: start, quartiles, end' &&
      p.inference_aggregation === 'mean over model patches per segment';
  } catch { return false; }
}
function headSpec(row) {
  const fixed = HEADS.get(`${row.model_id}:${row.class_name}`);
  if (fixed) return fixed;
  const family = LABELS.get(row.model_id);
  return family && /^[a-z0-9][a-z0-9_ -]{0,63}$/.test(row.class_name) ? [`${family}:${row.class_name}`, 0, 1] : null;
}
function summary(values, full, total) {
  values.sort((a, b) => a - b);
  const n = values.length;
  const q = p => { if (!n) return null; const i = (n - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return Math.round((values[lo] + (values[hi] - values[lo]) * (i - lo)) * 10000) / 10000; };
  return { covered: n, missing: total - n, full_window_coverage: full, min: values[0] ?? null,
    p10: q(.1), median: q(.5), p90: q(.9), max: values.at(-1) ?? null };
}
function scopeAccumulator(ids) {
  const metrics = new Map([...HEADS.values()].map(([name]) => [name, { values: [], full: 0 }]));
  const pairs = [['arousal','valence',5,5], ['arousal','danceability',5,.5], ['voice','brightness',.5,.5]];
  const joint = pairs.map(([x,y,a,b]) => ({ x,y,x_midpoint:a,y_midpoint:b, below_below:0,below_at_or_above:0,at_or_above_below:0,at_or_above_both:0,covered:0 }));
  let indexed = 0, withScores = 0;
  const members = new Set(ids);
  return { add(id,row) {
    if (!members.has(id)) return;
    indexed++;
    if (row.size) withScores++;
    for (const [key, head] of row) {
      let metric = metrics.get(key);
      if (!metric) { metric = { values: [], full: 0 }; metrics.set(key, metric); }
      if (metrics.size > 160) throw Error('unexpected model label count');
      metric.values.push(head.value);
      if (head.full) metric.full++;
    }
    for (const j of joint) {
      const x = row.get(j.x)?.value, y = row.get(j.y)?.value;
      if (x === undefined || y === undefined) continue;
      j.covered++;
      j[x < j.x_midpoint ? (y < j.y_midpoint ? 'below_below' : 'below_at_or_above') : (y < j.y_midpoint ? 'at_or_above_below' : 'at_or_above_both')]++;
    }
  }, finish() {
    return { recordings: ids.length, source_matched_indexed: indexed, with_valid_scores: withScores,
      missing_or_unmatched: ids.length - indexed,
      metrics: Object.fromEntries([...metrics].sort(([a],[b])=>a.localeCompare(b)).map(([key,m])=>[key,summary(m.values,m.full,ids.length)])),
      joint: joint.map(j=>({...j,missing:ids.length-j.covered})) };
  }};
}
export function summarizeEssentiaScope(ids, records) {
  const accumulator=scopeAccumulator(ids);
  for(const [id,row] of records) accumulator.add(id,row);
  return accumulator.finish();
}
export function readEssentiaLandscape(indexPath, sourcePath, expectedModelsHash, scopes) {
  if (!validLandscapeScopes(scopes) || !/^[a-f0-9]{64}$/.test(expectedModelsHash)) return null;
  let index, source;
  try {
    index = new Database(indexPath, { readonly:true,fileMustExist:true,timeout:50 });
    source = new Database(sourcePath, { readonly:true,fileMustExist:true,timeout:50 });
    for (const db of [index,source]) { db.defaultSafeIntegers(true); db.pragma('query_only = ON'); db.exec('BEGIN'); }
    const contract = index.prepare('SELECT version,models_sha256 FROM contract WHERE id=1').get();
    if (contract?.version !== 3n || contract.models_sha256 !== expectedModelsHash) return null;
    const cursor = index.prepare('SELECT segment_id FROM cursor_state WHERE id=1').get();
    if (!cursor || typeof cursor.segment_id !== 'bigint') return null;
    const ids = [...new Set(Object.values(scopes).flat())];
    const accumulators=Object.entries(scopes).map(([name,ids])=>[name,scopeAccumulator(ids)]);
    for (let offset=0;offset<ids.length;offset+=256) {
      const records=new Map();
      const batch=ids.slice(offset,offset+256), marks=batch.map(()=>'?').join(',');
      const projected=index.prepare(`SELECT * FROM evidence WHERE ready=1 AND track_id IN (${marks})`).all(...batch);
      const live=source.prepare(`SELECT a.analysis_id,a.track_id,a.source_size,a.source_mtime_ns,i.source_path,
        r.run_id,r.code_version,r.provenance_json FROM track_analysis a JOIN source_inventory i ON i.track_id=a.track_id
        JOIN analysis_run r ON r.run_id=a.run_id WHERE a.status='complete' AND i.nav_missing=0 AND i.path_status='mapped'
        AND a.track_id IN (${marks})`).all(...batch);
      const group=rows=>{ const map=new Map(); for(const row of rows) { const arr=map.get(row.track_id)??[]; arr.push(row);map.set(row.track_id,arr); } return map; };
      const pp=group(projected), ll=group(live), accepted=new Map();
      for(const id of batch) {
        if(pp.get(id)?.length!==1 || ll.get(id)?.length!==1) continue;
        const p=pp.get(id)[0], l=ll.get(id)[0];
        if(p.analysis_id!==l.analysis_id || p.run_id!==l.run_id || p.source_path!==l.source_path || p.source_size!==l.source_size ||
          p.source_mtime_ns!==l.source_mtime_ns || p.provenance_json!==l.provenance_json || !provenanceMatches(l,expectedModelsHash) ||
          p.expected_windows<1n || p.expected_windows>5n || p.expected_windows!==p.indexed_windows) continue;
        accepted.set(p.analysis_id,{id,expected:p.expected_windows}); records.set(id,new Map());
      }
      if (!accepted.size) continue;
      const heads=index.prepare(`SELECT * FROM head_summary WHERE analysis_id IN (${[...accepted].map(()=>'?').join(',')})`).all(...accepted.keys());
      for(const h of heads) {
        const spec=headSpec(h), a=accepted.get(h.analysis_id);
        if(!spec || !a || h.expected_windows!==a.expected || h.valid_windows<1n || h.valid_windows>a.expected ||
          typeof h.mean!=='number' || !Number.isFinite(h.mean) || h.mean<spec[1] || h.mean>spec[2]) continue;
        records.get(a.id).set(spec[0],{value:h.mean,full:h.valid_windows===a.expected});
      }
      for(const [id,row] of records) for(const [,accumulator] of accumulators) accumulator.add(id,row);
    }
    return {status:'indexed_observation', modelsHash:expectedModelsHash, indexCursor:String(cursor.segment_id),
      scopes:Object.fromEntries(accumulators.map(([name,accumulator])=>[name,accumulator.finish()])),
      note:'Full requested distinct-ID scopes, no sample extrapolation. Model-native means over valid sampled windows, not calibrated probabilities or measured whole-track traits. Source database identity/provenance matched; physical files were NOT stat-verified. Separate read snapshots, not atomic across databases. Joint bins use native scale midpoints, not validated classifications. Missing heads are unknown.'};
  } catch { return null; }
  finally { for(const db of [source,index]) try { db?.close(); } catch {} }
}
if (!isMainThread && workerData?.operation==='essentiaLandscape') {
  parentPort.postMessage(readEssentiaLandscape(workerData.indexPath,workerData.sourcePath,workerData.modelsHash,workerData.scopes));
}
