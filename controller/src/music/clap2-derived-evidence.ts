// Same-generation mood calibration and fenced publication. Raw acoustic mood
// affinity is not a probability or an editorial tag. The coordinated cutover
// must call clearAcousticDerivations in its own activation transaction.
import type Database from 'better-sqlite3';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import { identityCosine, type AcousticVector } from './clap2-temporal.js';
import { computeBaselines, prunedBaselines, selectAudioMoods, moodStateHashFor } from './audio-calibration.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import { withdrawTextEvidence } from './clap2-text-evidence.js';

export interface MoodScoreRow { id: string; scores: Record<string, number>; moods: string[] }
export function scoreClap2Moods(rows: Iterable<{id: string; vector: Float32Array}>, vocab: readonly string[], queries: readonly AcousticVector[]) {
  if (!vocab.length || new Set(vocab).size !== vocab.length || vocab.length !== queries.length ||
      queries.some(q => identityCosine(q,q,CLAP2_GENERATION) === null)) throw new Error('Invalid CLAP2 mood vocabulary or query');
  const scored: MoodScoreRow[] = [];
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row.id || ids.has(row.id)) throw new Error('Invalid mood recording identity');
    ids.add(row.id);
    const scores: Record<string, number> = Object.create(null);
    queries.forEach((query,i) => {
      const cosine = identityCosine({generation:CLAP2_GENERATION, values:row.vector},query,CLAP2_GENERATION);
      if (cosine === null) throw new Error('Invalid CLAP2 recording vector');
      scores[vocab[i]] = cosine;
    });
    scored.push({id:row.id,scores,moods:[]});
  }
  const nondegenerate = Object.fromEntries(Object.entries(computeBaselines(scored.map(row=>row.scores))).filter(([,b])=>b.sd>=1e-3));
  const baselines = prunedBaselines(nondegenerate);
  // Do not introduce uncalibrated CLAP2 labels on a raw cross-prompt axis.
  if (baselines) for (const row of scored) row.moods = selectAudioMoods(row.scores,baselines);
  return {rows:scored, calibrated:baselines!==null};
}

// Shared columns have no row-level generation in B50. Clear them atomically
// at cutover/rollback before exposing a new generation. Preserve all editorial
// moods, energy, lyrics, Essentia and independent text vectors. Mark text
// documents dirty and withdraw their stale vectors atomically.
export function clearAcousticDerivations(db: Database.Database): number {
  if (!db.inTransaction) throw new Error('Acoustic derivation reset requires transaction');
  const ids=(db.prepare('SELECT id FROM tracks WHERE audio_moods IS NOT NULL OR text_vector_dirty=1').all() as {id:string}[]).map(r=>r.id);
  const removed=withdrawTextEvidence(db,ids);
  db.exec(`UPDATE tracks SET audio_moods=NULL,audio_mood_scores_json=NULL,map_x=NULL,map_y=NULL;
    UPDATE audio_embedding_meta SET mood_vocab_hash=NULL WHERE pk=1;
    DELETE FROM map_projection_meta WHERE pk=1;`);
  return removed;
}

export function invalidateAcousticDerivations(db: Database.Database,id: string): void {
  if (!db.inTransaction) throw new Error('Acoustic derivation invalidation requires transaction');
  if(db.prepare('SELECT 1 FROM tracks WHERE id=? AND (audio_moods IS NOT NULL OR text_vector_dirty=1)').get(id))withdrawTextEvidence(db,[id]);
  db.prepare(`UPDATE tracks SET audio_moods=NULL,audio_mood_scores_json=NULL,map_x=NULL,map_y=NULL WHERE id=?`).run(id);
  db.exec(`UPDATE audio_embedding_meta SET mood_vocab_hash=NULL WHERE pk=1;
    DELETE FROM map_projection_meta WHERE pk=1;`);
}

export function clap2MoodHash(vocabHash:string,token:string,calibrated:boolean):string {
  return moodStateHashFor(JSON.stringify([CLAP2_GENERATION,token,vocabHash]),calibrated);
}

// Publish all scores/labels and their calibration stamp atomically. Token
// rotates on every admitted acoustic catalogue mutation, not only cutover.
export function publishClap2Moods(db: Database.Database,token:string,vocabHash:string, result:ReturnType<typeof scoreClap2Moods>):boolean {
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||active.token!==token)return false;
    const ids=(db.prepare(`SELECT r.id FROM clap2_recordings r JOIN tracks t ON t.id=r.id WHERE r.historical_state='complete' ORDER BY r.id`).all() as {id:string}[]).map(r=>r.id);
    const supplied=result.rows.map(r=>r.id).sort();
    if(ids.length!==supplied.length||ids.some((id,i)=>id!==supplied[i]))throw new Error('Incomplete CLAP2 mood cohort');
    const orphaned=(db.prepare(`SELECT id FROM tracks WHERE audio_moods IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM clap2_recordings r WHERE r.id=tracks.id AND r.historical_state='complete')`).all() as {id:string}[]).map(r=>r.id);
    withdrawTextEvidence(db,orphaned);
    db.exec(`UPDATE tracks SET audio_moods=NULL,audio_mood_scores_json=NULL WHERE NOT EXISTS
      (SELECT 1 FROM clap2_recordings r WHERE r.id=tracks.id AND r.historical_state='complete');`);
    const changed=db.prepare('SELECT 1 FROM tracks WHERE id=? AND audio_moods IS NOT ?');
    withdrawTextEvidence(db,result.rows.filter(row=>changed.get(row.id,JSON.stringify(row.moods))).map(row=>row.id));
    const stmt=db.prepare('UPDATE tracks SET audio_moods=?,audio_mood_scores_json=? WHERE id=?');
    for(const row of result.rows) {
      const labels=JSON.stringify(row.moods);
      stmt.run(labels,JSON.stringify(row.scores),row.id);
    }
    db.prepare(`INSERT INTO audio_embedding_meta(pk,model,dim,set_at,mood_vocab_hash) VALUES(1,?,?,?,?)
      ON CONFLICT(pk) DO UPDATE SET mood_vocab_hash=excluded.mood_vocab_hash`).run(CLAP2_GENERATION,640,new Date().toISOString(),clap2MoodHash(vocabHash,token,result.calibrated));
    return true;
  }).immediate();
}

export function acousticMapSpace(kind: string): string {
  return kind === 'clap2' ? `audio:${CLAP2_GENERATION}` : 'audio';
}

// UMAP is computed outside the write transaction. Never publish coordinates
// from a retired snapshot. Existing legacy map calls retain their old shape.
export function publishAcousticMap(db: Database.Database, expected: ReturnType<typeof acousticGeneration>, algo:string,
  coords: readonly {id:string;x:number;y:number}[]):boolean {
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if (!active.table || active.kind!==expected.kind || active.token!==expected.token) return false;
    if (new Set(coords.map(c=>c.id)).size!==coords.length || coords.some(c=>!c.id||!Number.isFinite(c.x)||!Number.isFinite(c.y)||c.x<0||c.x>1||c.y<0||c.y>1)) throw new Error('Invalid acoustic map coordinates');
    db.exec('UPDATE tracks SET map_x=NULL,map_y=NULL WHERE map_x IS NOT NULL OR map_y IS NOT NULL');
    const write=db.prepare('UPDATE tracks SET map_x=?,map_y=? WHERE id=?');
    for(const c of coords)write.run(c.x,c.y,c.id);
    db.prepare(`INSERT INTO map_projection_meta(pk,algo,space,count,set_at) VALUES(1,?,?,?,?)
      ON CONFLICT(pk) DO UPDATE SET algo=excluded.algo,space=excluded.space,count=excluded.count,set_at=excluded.set_at`).run(algo,acousticMapSpace(active.kind),coords.length,new Date().toISOString());
    return true;
  }).immediate();
}
