// Explicitly configured, read-only Navidrome source authority for targeted
// analysis jobs. Never used by playback or by catalogue-wide discovery.
import { open, realpath, stat, mkdtemp, rm } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { OriginalSource } from './clap2-generation-write.js';

export interface SourceRow { libraryRoot: string; relativePath: string; missing: number }
export interface LibraryRoot { library: string; path: string }
export interface SourceObservation { path: string; source: OriginalSource }
export type SourceLookup = (id: string) => SourceRow | null;
export function contained(root: string, path: string): boolean {
  const r = relative(root, path);
  return r !== '' && r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r);
}
export function sameObservation(a: SourceObservation, b: SourceObservation): boolean {
  return a.path === b.path && Object.keys(a.source).every(k => a.source[k as keyof OriginalSource] === b.source[k as keyof OriginalSource]);
}
function fingerprint(library: string, s: BigIntStats): OriginalSource {
  return { library, deviceId: String(s.dev), fileId: String(s.ino), sizeBytes: String(s.size), mtimeNs: String(s.mtimeNs) };
}
export function createSourceObserver(lookup: SourceLookup, roots: Readonly<Record<string, LibraryRoot>>) {
  return async (id: string): Promise<SourceObservation | null> => {
    try {
      const row = lookup(id);
      if (!row || row.missing !== 0 || !Object.hasOwn(roots, row.libraryRoot)) return null;
      const mapped = roots[row.libraryRoot];
      if (!mapped.library || !isAbsolute(mapped.path) || !row.relativePath || isAbsolute(row.relativePath) || row.relativePath.split('/').some(p => p === '..' || p === '.' || !p)) return null;
      const root = await realpath(mapped.path);
      const path = await realpath(join(root, row.relativePath));
      if (!contained(root, path)) return null;
      const s = await stat(path, { bigint: true });
      if (!s.isFile() || s.size <= 0n || s.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      return { path, source: fingerprint(mapped.library, s) };
    } catch { return null; }
  };
}

// Copy from one opened original descriptor, not from a capped/transcoded URL.
// The private staging directory is removed in all caller outcomes. Exact
// before/after original stats plus byte count are evidence, not a content hash.
export async function stageOriginal(observation: SourceObservation, root: string) {
  const dir = await mkdtemp(join(await realpath(root), 'clap2-'));
  const path = join(dir, 'original');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const src = await open(observation.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await src.stat({ bigint: true });
      if (!before.isFile() || !sameObservation(observation, { path: observation.path, source: fingerprint(observation.source.library, before) })) throw new Error('source changed before copy');
      const dst = await open(path, 'wx', 0o600);
      try {
        const buf = Buffer.alloc(1024 * 1024);
        let remaining = Number(before.size);
        while (remaining > 0) {
          const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, remaining), null);
          if (!bytesRead) throw new Error('short original read');
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await dst.write(buf, offset, bytesRead - offset, null);
            if (!bytesWritten) throw new Error('short staging write');
            offset += bytesWritten;
          }
          remaining -= bytesRead;
        }
      }
      finally { await dst.close(); }
      const after = await src.stat({ bigint: true });
      const staged = await stat(path, { bigint: true });
      if (!sameObservation(observation, { path: observation.path, source: fingerprint(observation.source.library, after) }) || String(staged.size) !== observation.source.sizeBytes) throw new Error('source changed during copy');
    } finally { await src.close(); }
    return { path, expectedBytes: Number(observation.source.sizeBytes), complete: true as const, cleanup };
  } catch (err) { await cleanup(); throw err; }
}
