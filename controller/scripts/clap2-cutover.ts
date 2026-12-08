import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { isAbsolute } from 'node:path';
import { activateImportedClap2, rollbackClap2 } from '../src/music/clap2-cutover.js';
import { readSourceRevisions } from '../src/music/clap2-source-revisions.js';
import { acousticGeneration } from '../src/music/library-db/acoustic-generation.mjs';

const [mode,path,confirmation,...args]=process.argv.slice(2);
if(!path||!isAbsolute(path)||!['inspect','activate','rollback'].includes(mode)||
  (mode==='inspect'?(confirmation!==undefined):confirmation!=='ALL_LIBRARY_PROCESSES_STOPPED_SOURCE_SCAN_QUIESCENT_AND_BACKUP_VERIFIED')||
  (mode==='activate'?(args.length!==4||args.slice(0,3).some(a=>!/^\d+$/.test(a))||!isAbsolute(args[3])):mode==='rollback'?args.length!==1:args.length!==0)) {
  throw new Error('Usage: inspect ABS_DB | activate ABS_DB ALL_LIBRARY_PROCESSES_STOPPED_SOURCE_SCAN_QUIESCENT_AND_BACKUP_VERIFIED COMPLETE UNAVAILABLE WINDOWS ABS_NAVIDROME_DB | rollback ABS_DB ALL_LIBRARY_PROCESSES_STOPPED_SOURCE_SCAN_QUIESCENT_AND_BACKUP_VERIFIED ACTIVE_TOKEN');
}
const db=new Database(path,{fileMustExist:true,readonly:mode==='inspect'});
try {
  sqliteVec.load(db);
  let revisions: ReturnType<typeof readSourceRevisions> = [];
  if(mode==='activate') {
    if(process.env.SUBWAVE_CLAP2_NAVIDROME_DB!==args[3])throw new Error('Activation source DB must match configured incremental source');
    const source=new Database(args[3],{readonly:true,fileMustExist:true,timeout:1000});
    try {source.pragma('query_only=ON');revisions=readSourceRevisions(source);} finally {source.close();}
  }
  const result=mode==='inspect'?acousticGeneration(db):mode==='activate'?activateImportedClap2(db,{complete:Number(args[0]),unavailable:Number(args[1]),windows:Number(args[2])},revisions):rollbackClap2(db,args[0]);
  console.log(JSON.stringify(result));
} finally {db.close();}
