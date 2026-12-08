import { Worker } from 'node:worker_threads';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { sameClap2Binding } from './clap2-director-evidence.js';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import type { queryBridgeLandscape } from './library-db/clap2-bridge-query.mjs';
interface BridgeScope { ids:readonly string[]; targetIds:readonly string[]; fromId:string; toId?:string }
type Summary=NonNullable<ReturnType<typeof queryBridgeLandscape>>;
let busy=false;
export function queryClap2Bridges(binding:Clap2ActivationBinding,scope:BridgeScope):Promise<Summary|null>{
  if(busy)return Promise.resolve(null);
  busy=true;
  return new Promise(resolve=>{
    let worker:Worker;
    try{worker=new Worker(new URL('./library-db/clap2-bridge-worker.mjs',import.meta.url),{execArgv:[]});}
    catch{busy=false;resolve(null);return;}
    let done=false;
    const finish=(result:Summary|null)=>{if(done)return;done=true;clearTimeout(timer);void worker.terminate().catch(()=>{}).finally(()=>{busy=false;resolve(result);});};
    const timer=setTimeout(()=>finish(null),20000);
    worker.once('message',finish);worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
    try{worker.postMessage({...scope,path:binding.path,generation:binding.generation,activationToken:binding.activationToken});}catch{finish(null);}
  });
}
export async function readClap2Bridges(scope:BridgeScope,binding:()=>Clap2ActivationBinding|null,query=queryClap2Bridges){
  try{
    const initial=binding();if(!initial||initial.generation!==CLAP2_GENERATION||!scope.ids.length||!scope.targetIds.length)return null;
    const summary=await query(initial,scope);
    if(!summary||summary.generation!==initial.generation||!sameClap2Binding(initial,binding())||summary.recordings!==scope.ids.length||summary.target_recordings!==scope.targetIds.length)return null;
    const ids=new Set(scope.ids),targets=new Set(scope.targetIds);
    if(summary.targets.some(t=>!targets.has(t.id)||t.id===scope.fromId||[...t.boundary.examples,...t.development.examples].some(e=>!ids.has(e.id)||e.id===t.id||e.id===scope.fromId)))return null;
    return {binding:initial,summary};
  }catch{return null;}
}
// Model-facing evidence never includes raw catalogue IDs. Examples are not
// part of the existing H/C grounding-reference or queue contracts.
export function projectBridgeLandscape(summary:Summary){
  return {...summary,targets:summary.targets.map(({id:_id,...target})=>({...target,
    boundary:{...target.boundary,examples:target.boundary.examples.map(({id:_id,...e})=>e)},
    development:{...target.development,examples:target.development.examples.map(({id:_id,...e})=>e)}}))};
}
