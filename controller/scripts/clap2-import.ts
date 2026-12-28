import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { importClap2Generation } from '../src/music/clap2-library-index.js';
import { acousticGeneration } from '../src/music/library-db/acoustic-generation.mjs';
const [targetPath, stagePath, confirmation, ...extra] = process.argv.slice(2);
if (!targetPath || !stagePath || ![targetPath,stagePath].every(isAbsolute) || extra.length || confirmation !== 'ALL_LIBRARY_PROCESSES_STOPPED_AND_BACKUP_VERIFIED') throw new Error('Usage: clap2-import ABS_TARGET ABS_STAGE ALL_LIBRARY_PROCESSES_STOPPED_AND_BACKUP_VERIFIED');
const hash = createHash('sha256');
for await (const chunk of createReadStream(stagePath)) hash.update(chunk);
if (hash.digest('hex') !== 'cfa31d57b63bb372100d6fdde18874c161bca1432c9b100583d6e7b568318ec0') throw new Error('Unqualified staging artifact');
const source = new Database(stagePath, {readonly:true,fileMustExist:true});
try {
  const target = new Database(targetPath,{fileMustExist:true});
  try {
    sqliteVec.load(target);
    if (acousticGeneration(target).kind !== 'legacy') throw new Error('Import requires inactive legacy generation');
    console.log(JSON.stringify(importClap2Generation(target, source)));
  } finally { target.close(); }
} finally { source.close(); }
