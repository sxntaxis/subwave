// Text embeddings use a separate model, but their document includes audio
// mood labels. Withdraw documents whose acoustic inputs change, and fence the
// asynchronous embedding result before publishing. No text-model migration.
import type Database from 'better-sqlite3';
import { acousticGeneration, sameAcousticGeneration } from './library-db/acoustic-generation.mjs';

type Generation = ReturnType<typeof acousticGeneration>;
export interface TextAcousticSnapshot { generation: Generation; moods: ReadonlyMap<string, string | null> }

/** Caller holds the derivation transaction. Point deletes work with vec0. */
export function withdrawTextEvidence(db: Database.Database, ids: Iterable<string>): number {
  if (!db.inTransaction) throw new Error('Text evidence withdrawal requires transaction');
  const remove = db.prepare('DELETE FROM track_vectors WHERE id=?');
  const dirty = db.prepare('UPDATE tracks SET text_vector_dirty=1 WHERE id=?');
  let removed=0;
  for (const id of ids) { removed+=remove.run(id).changes; dirty.run(id); }
  return removed;
}

/** Capture in the same read transaction that builds the embedding documents. */
export function captureTextAcousticSnapshot(db: Database.Database, ids: readonly string[]): TextAcousticSnapshot {
  const read=db.prepare('SELECT audio_moods FROM tracks WHERE id=?');
  const moods=new Map<string,string|null>();
  for(const id of ids) {
    const row=read.get(id) as {audio_moods:string|null}|undefined;
    if(row)moods.set(id,row.audio_moods);
  }
  return {generation:acousticGeneration(db),moods};
}

/** Caller also verifies the same open DB handle/nonce. Compare the exact mood
 * input, not a dirty bit (which an overlapping embedding job can clear).
 * Before the first cutover, keep legacy text write behavior unchanged. */
export function publishTextAcousticSnapshot(db: Database.Database, snapshot: TextAcousticSnapshot,
  ids: readonly string[], write:(id:string,index:number)=>void): number {
  return db.transaction(()=>{
    const current=acousticGeneration(db);
    if(current.kind==='unavailable'||!sameAcousticGeneration(current,snapshot.generation))return 0;
    const read=db.prepare('SELECT audio_moods FROM tracks WHERE id=?');
    let written=0;
    ids.forEach((id,i)=>{
      if(!snapshot.moods.has(id))return;
      const row=read.get(id) as {audio_moods:string|null}|undefined;
      if(!row)return;
      if(current.token!=='legacy'&&row.audio_moods!==snapshot.moods.get(id))return;
      write(id,i);written++;
    });
    return written;
  }).immediate();
}
