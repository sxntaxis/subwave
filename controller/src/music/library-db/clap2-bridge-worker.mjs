import { parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { queryBridgeLandscape } from './clap2-bridge-query.mjs';
parentPort.once('message',job=>{
  let db;
  try{db=new Database(job.path,{readonly:true,fileMustExist:true,timeout:250});parentPort.postMessage(queryBridgeLandscape(db,job));}
  catch{parentPort.postMessage(null);}finally{db?.close();}
});
