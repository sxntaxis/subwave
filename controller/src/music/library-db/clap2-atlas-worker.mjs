import { parentPort } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { ATLAS_INDEX_SHA, ATLAS_PROBES_SHA, queryAtlasLandscape, queryAtlasConcepts } from './clap2-atlas-query.mjs';
parentPort.once('message',job=>{
  let db,index;
  try{
    const bytes=readFileSync(job.indexPath);
    if(createHash('sha256').update(bytes).digest('hex')!==ATLAS_INDEX_SHA)throw new Error('Atlas index digest mismatch');
    // Explicitly provisioned immutable asset, not a writable cache or authority.
    index=new Database(job.indexPath,{readonly:true,fileMustExist:true,timeout:250});
    if(process.env.SUBWAVE_CLAP2_ATLAS_PROBES){
      const raw=readFileSync(process.env.SUBWAVE_CLAP2_ATLAS_PROBES);
      if(raw.length!==3297*640*4||createHash('sha256').update(raw).digest('hex')!==ATLAS_PROBES_SHA)throw new Error('Atlas probe digest mismatch');
      const probes=new Float32Array(3297*640);
      for(let i=0;i<probes.length;i++)probes[i]=raw.readFloatLE(i*4);
      job.probes=probes;
    }
    db=new Database(job.path,{readonly:true,fileMustExist:true,timeout:250});
    parentPort.postMessage(job.mode==='concepts'?queryAtlasConcepts(db,index,job):queryAtlasLandscape(db,index,job));
  }catch{parentPort.postMessage(null);}finally{index?.close();db?.close();}
});
