// Per-decision discovery session. The model can select a captured scope and
// concepts, never provide recording IDs, DB paths, generation tokens or SQL.
import { Worker } from 'node:worker_threads';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { sameClap2Binding } from './clap2-director-evidence.js';
import { projectBridgeLandscape } from './clap2-bridge-landscape.js';
import type { queryAtlasConcepts } from './library-db/clap2-atlas-query.mjs';
import type { queryBridgeLandscape } from './library-db/clap2-bridge-query.mjs';
const names=['configured','currentDiscovery','hardPolicyCeiling','upcoming'] as const;
export type DiscoveryScope=typeof names[number];
type Scopes=Partial<Record<DiscoveryScope,readonly string[]>>;
type AtlasResult=ReturnType<typeof queryAtlasConcepts>;
type BridgeResult=NonNullable<ReturnType<typeof queryBridgeLandscape>>;
export type DiscoveryRead=(kind:'concepts'|'bridges',job:Record<string,unknown>,signal:AbortSignal)=>Promise<unknown>;
const workerRead:DiscoveryRead=(kind,job,signal)=>new Promise(resolve=>{
  if(signal.aborted){resolve(null);return;}
  let worker:Worker;
  try{worker=new Worker(new URL(kind==='concepts'?'./library-db/clap2-atlas-worker.mjs':'./library-db/clap2-bridge-worker.mjs',import.meta.url),{execArgv:[]});}
  catch{resolve(null);return;}
  let done=false;
  const finish=(value:unknown)=>{if(done)return;done=true;signal.removeEventListener('abort',abort);void worker.terminate().catch(()=>{}).finally(()=>resolve(value));};
  const abort=()=>finish(null);
  signal.addEventListener('abort',abort,{once:true});
  worker.once('message',finish);worker.once('error',abort);worker.once('exit',abort);
  try{worker.postMessage(job);}catch{abort();}
});
export function createDirectorDiscovery(options:{binding:Clap2ActivationBinding;currentBinding:()=>Clap2ActivationBinding|null;scopes:Scopes;predecessorId?:string|null;indexPath?:string;deadlineAt:number;read?:DiscoveryRead;now?:()=>number}){
  const initial={...options.binding}, scopes:Scopes={};
  for(const name of names){const ids=options.scopes[name];if(ids)scopes[name]=[...ids];}
  const now=options.now??Date.now,read=options.read??workerRead;
  let calls=0,busy=false,closed=false;let active:AbortController|undefined;
  const unavailable=(reason:string)=>({status:'unavailable' as const,reason});
  const stillBound=()=>!closed&&now()<options.deadlineAt&&sameClap2Binding(initial,options.currentBinding());
  async function run(kind:'concepts'|'bridges',job:Record<string,unknown>,external?:AbortSignal){
    if(!stillBound()||external?.aborted)return unavailable('stale_or_expired');
    if(busy||calls>=2)return unavailable('discovery_budget');
    calls++;busy=true;
    const abort=new AbortController();active=abort;
    const cancel=()=>abort.abort();external?.addEventListener('abort',cancel,{once:true});
    const timer=setTimeout(cancel,Math.max(1,Math.min(8000,options.deadlineAt-now())));
    try{
      const result=await read(kind,{...job,path:initial.path,generation:initial.generation,activationToken:initial.activationToken},abort.signal);
      return !abort.signal.aborted&&stillBound()&&result?result:unavailable('read_unavailable');
    }catch{return unavailable('read_unavailable');}
    finally{clearTimeout(timer);external?.removeEventListener('abort',cancel);active=undefined;busy=false;}
  }
  return {
    binding:initial,
    hasConcepts:!!options.indexPath&&names.some(n=>!!scopes[n]?.length),
    hasBridges:!!options.predecessorId&&!!scopes.currentDiscovery?.length,
    close(){closed=true;active?.abort();},
    async concepts(scope:DiscoveryScope,terms:string[],signal?:AbortSignal){
      const ids=names.includes(scope)?scopes[scope]:undefined;
      if(!ids||!options.indexPath||!Array.isArray(terms)||terms.length<1||terms.length>3||terms.some(t=>typeof t!=='string'||!t.trim()||t.length>160))return unavailable('invalid_or_unobserved_scope');
      const result=await run('concepts',{mode:'concepts',scope,ids,terms,indexPath:options.indexPath},signal) as AtlasResult|ReturnType<typeof unavailable>;
      if(result.status==='unavailable')return result;
      if(result.generation!==initial.generation||result.scope!==scope)return unavailable('invalid_reply');
      if(result.status==='resolve_concepts')return result;
      if(result.status!=='available'||result.recordings!==ids.length||!Number.isSafeInteger(result.covered)||result.covered!<0||result.covered!>ids.length||result.missing_or_changed!==ids.length-result.covered!||!Number.isSafeInteger(result.intersection_count)||result.intersection_count!<0||result.intersection_count!>result.covered!)return unavailable('invalid_reply');
      return result;
    },
    async bridges(target:'currentDiscovery'|'upcoming',signal?:AbortSignal){
      const ids=scopes.currentDiscovery,targetIds=target==='currentDiscovery'||target==='upcoming'?scopes[target]:undefined,fromId=options.predecessorId;
      if(!ids?.length||!targetIds?.length||!fromId)return unavailable('invalid_or_unobserved_scope');
      const result=await run('bridges',{ids,targetIds,fromId},signal) as BridgeResult|ReturnType<typeof unavailable>;
      if('status' in result)return result;
      if(result.generation!==initial.generation||result.recordings!==ids.length||result.target_recordings!==targetIds.length||!Array.isArray(result.targets))return unavailable('invalid_reply');
      const members=new Set(ids),targets=new Set(targetIds);
      if(result.targets.some(t=>!targets.has(t.id)||t.id===fromId||[...t.boundary.examples,...t.development.examples].some(e=>!members.has(e.id)||e.id===t.id||e.id===fromId)))return unavailable('invalid_reply');
      return {status:'available' as const,target,...projectBridgeLandscape(result)};
    },
  };
}
