import { Worker } from 'node:worker_threads';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { sameClap2Binding } from './clap2-director-evidence.js';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import { clap2MoodHash } from './clap2-derived-evidence.js';
import type { queryArousalContrast } from './library-db/clap2-arousal-query.mjs';
import type { summarizeAcousticCohort } from './library-db/clap2-landscape-query.mjs';
type Summary=ReturnType<typeof summarizeAcousticCohort> & {calibrated_mood_contrast?:ReturnType<typeof queryArousalContrast>};
// One read at a time, no pending job backlog and no partial cohort result.
let busy=false;
export function queryClap2Landscape(binding:Clap2ActivationBinding,ids:readonly string[],predecessorId:string|null,expectedMoodStamp?:string):Promise<Summary|null>{
  if(busy)return Promise.resolve(null);
  busy=true;
  return new Promise(resolve=>{
    let worker:Worker;
    try{worker=new Worker(new URL('./library-db/clap2-landscape-worker.mjs',import.meta.url),{execArgv:[]});}
    catch{busy=false;resolve(null);return;}
    let done=false;
    const finish=(result:Summary|null)=>{if(done)return;done=true;clearTimeout(timer);void worker.terminate().catch(()=>{}).finally(()=>{busy=false;resolve(result);});};
    // Whole-cohort optional evidence, not the old single lookup socket budget.
    const timer=setTimeout(()=>finish(null),20000);
    worker.once('message',finish);worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
    try{worker.postMessage({path:binding.path,generation:binding.generation,activationToken:binding.activationToken,ids,predecessorId,expectedMoodStamp});}catch{finish(null);}
  });
}
export async function readClap2CatalogueLandscape(ids:readonly string[],predecessorId:string|null,binding:()=>Clap2ActivationBinding|null,query=queryClap2Landscape,moodVocabularyHash?:string){
  try{
    const initial=binding();if(!initial||initial.generation!==CLAP2_GENERATION)return null;
    const expectedMoodStamp=moodVocabularyHash?clap2MoodHash(moodVocabularyHash,initial.activationToken,true):undefined;
    const summary=await query(initial,ids,predecessorId,expectedMoodStamp);
    if(!summary||summary.generation!==initial.generation||summary.recordings!==ids.length||!sameClap2Binding(initial,binding()))return null;
    const c=summary.coverage;
    if([c.available,c.historical_unavailable,c.unknown,c.invalid].some(n=>!Number.isSafeInteger(n)||n<0)||c.available+c.historical_unavailable+c.unknown+c.invalid!==ids.length)return null;
    return {binding:initial,summary};
  }catch{return null;}
}
