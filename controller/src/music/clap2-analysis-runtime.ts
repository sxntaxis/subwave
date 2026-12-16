// Optional deployment adapter. Read-only Navidrome DB and explicit per-library
// namespace mapping are prerequisites, not changes to the playback resolver.
import Database from 'better-sqlite3';
import { isAbsolute } from 'node:path';
import { createSourceObserver, stageOriginal, type LibraryRoot, type SourceRow } from './clap2-original-source.js';
import { beginClap2Write, commitClap2Write, invalidateClap2Write } from './clap2-generation-write.js';
import { getClap2RuntimeEncoder } from './clap2-runtime-encoder.js';
import { runClap2Job } from './clap2-incremental-job.js';
import { readSourceRevisions, reconcileSourceRevisions } from './clap2-source-revisions.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';

export function clap2MissingIds(db: Database.Database, scope?: readonly string[], limit?: number): string[] {
  if (acousticGeneration(db).kind !== 'clap2') return [];
  // Historical explicit unavailable rows are not blindly retried. A targeted
  // confirmed change may be submitted separately. No stat scan of known rows.
  const rows = db.prepare('SELECT t.id FROM tracks t LEFT JOIN clap2_recordings r ON t.id=r.id WHERE r.id IS NULL ORDER BY t.id').all() as {id:string}[];
  const scoped = scope ? new Set(scope) : null;
  return rows.map(r=>r.id).filter(id=>!scoped||scoped.has(id)).slice(0, limit ?? rows.length);
}
export function createClap2AnalysisRuntime(db: Database.Database) {
  const env = process.env;
  const sourceDb = env.SUBWAVE_CLAP2_NAVIDROME_DB;
  const stageRoot = env.SUBWAVE_CLAP2_COMPLETE_ROOT;
  const rootsJson = env.SUBWAVE_CLAP2_LIBRARY_ROOTS_JSON;
  if (!sourceDb || !stageRoot || !rootsJson || !isAbsolute(sourceDb) || !isAbsolute(stageRoot)) return null;
  let roots: Record<string, LibraryRoot>;
  try {
    roots = JSON.parse(rootsJson);
    if (!roots || typeof roots !== 'object' || Array.isArray(roots) || !Object.keys(roots).length || Object.entries(roots).some(([k,v])=>!isAbsolute(k)||!v||typeof v.library!=='string'||!v.library||typeof v.path!=='string'||!isAbsolute(v.path))) return null;
  } catch { return null; }
  const encoder = getClap2RuntimeEncoder();
  if (!encoder) return null;
  const observe = createSourceObserver(id => {
    const source = new Database(sourceDb, { readonly:true, fileMustExist:true, timeout:1000 });
    try {
      source.pragma('query_only=ON');
      return source.prepare('SELECT l.path libraryRoot, m.path relativePath, m.missing FROM media_file m JOIN library l ON l.id=m.library_id WHERE m.id=?').get(id) as SourceRow | null;
    } finally { source.close(); }
  }, roots);
  const run = (id: string) => runClap2Job(id, {
    observe, begin: (id,s)=>beginClap2Write(db,id,s), invalidate: (t,s)=>invalidateClap2Write(db,t,s), stage: s=>stageOriginal(s,stageRoot),
    encode: (id,staged)=>encoder.audio(id,staged,180_000),
    commit: (ticket,a,s)=>commitClap2Write(db,ticket,a,s),
  });
  return Object.assign(run, { reconcile: async () => {
    const source = new Database(sourceDb, { readonly:true, fileMustExist:true, timeout:1000 });
    let revisions: ReturnType<typeof readSourceRevisions>;
    try { source.pragma('query_only=ON'); revisions=readSourceRevisions(source); }
    finally { source.close(); }
    return reconcileSourceRevisions(db,revisions,{observe,admit:(id,o)=>beginClap2Write(db,id,o.source)});
  }});
}
