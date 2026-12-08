import { Worker } from 'node:worker_threads';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { sameClap2Binding } from './clap2-director-evidence.js';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import type { EssentiaCatalogueScopes } from './essentia-evidence.js';
import type { queryAtlasLandscape } from './library-db/clap2-atlas-query.mjs';
type Summary = ReturnType<typeof queryAtlasLandscape>;
let busy=false;
function query(binding:Clap2ActivationBinding,indexPath:string,scopes:EssentiaCatalogueScopes):Promise<Summary|null>{
  if(busy)return Promise.resolve(null);
  busy=true;
  return new Promise(resolve=>{
    let worker:Worker;
    try{worker=new Worker(new URL('./library-db/clap2-atlas-worker.mjs',import.meta.url),{execArgv:[]});}
    catch{busy=false;resolve(null);return;}
    let done=false;
    const finish=(result:Summary|null)=>{if(done)return;done=true;clearTimeout(timer);void worker.terminate().catch(()=>{}).finally(()=>{busy=false;resolve(result);});};
    const timer=setTimeout(()=>finish(null),15000);
    worker.once('message',finish);worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
    try{worker.postMessage({path:binding.path,generation:binding.generation,activationToken:binding.activationToken,indexPath,scopes});}catch{finish(null);}
  });
}
export async function readAtlasCatalogueLandscape(scopes:EssentiaCatalogueScopes,binding:()=>Clap2ActivationBinding|null,read=query,indexPath=process.env.SUBWAVE_CLAP2_ATLAS_INDEX){
  try{
    const initial=binding();
    if(!indexPath||!initial||initial.generation!==CLAP2_GENERATION||!Object.keys(scopes).length)return null;
    const summary=await read(initial,indexPath,scopes);
    if(!summary||summary.generation!==initial.generation||!sameClap2Binding(initial,binding())||Object.keys(summary.scopes).length!==Object.keys(scopes).length)return null;
    for(const [name,ids] of Object.entries(scopes)){
      const row=summary.scopes[name];
      if(!row||row.recordings!==ids.length||!Number.isSafeInteger(row.covered)||row.covered<0||row.covered>ids.length||row.missing_or_changed!==ids.length-row.covered)return null;
    }
    return {binding:initial,summary};
  }catch{return null;}
}
