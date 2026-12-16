// Descriptive contrast of calibrated mood affinities, not perceived energy,
// a probability, or a replacement for editorial energy labels. Worker-safe.
export const HIGH_ENERGY_MOODS = Object.freeze(['energetic','workout','driving','celebratory','festival']);
export const LOW_ENERGY_MOODS = Object.freeze(['calm','reflective','spiritual','focus','night']);
export const MIN_BASELINE_TRACKS = 200;
const MIN_SD=1e-3;
const axis=[...HIGH_ENERGY_MOODS,...LOW_ENERGY_MOODS];
function scoreMap(raw){
  try{const v=JSON.parse(raw);return v&&typeof v==='object'&&!Array.isArray(v)?v:null;}catch{return null;}
}
/** All complete generation recordings define the reference distribution.
 * Use the same named mood axes as legacy calibration, but no label thresholds. */
export function summarizeArousalContrast(rows,ids){
  const reference=new Map(), stats=new Map(axis.map(m=>[m,{n:0,mean:0,m2:0}]));
  for(const row of rows){
    const scores=scoreMap(row.scores);
    if(!scores||reference.has(row.id))return null;
    const values=new Map();
    for(const m of axis){const v=scores[m];if(typeof v!=='number'||!Number.isFinite(v)||v< -1||v>1)continue;
      values.set(m,v);const s=stats.get(m);s.n++;const delta=v-s.mean;s.mean+=delta/s.n;s.m2+=delta*(v-s.mean);}
    reference.set(row.id,values);
  }
  const baseline=new Map([...stats].filter(([,s])=>s.n>=MIN_BASELINE_TRACKS&&Math.sqrt(s.m2/s.n)>=MIN_SD).map(([m,s])=>[m,{mean:s.mean,sd:Math.sqrt(s.m2/s.n),n:s.n}]));
  const high=HIGH_ENERGY_MOODS.filter(m=>baseline.has(m)),low=LOW_ENERGY_MOODS.filter(m=>baseline.has(m));
  if(high.length<2||low.length<2)return null;
  const values=[];
  const side=(names,scores)=>{const zs=names.map(m=>scores.has(m)?(scores.get(m)-baseline.get(m).mean)/baseline.get(m).sd:null);return zs.some(z=>z===null)?null:zs.reduce((a,b)=>a+b,0)/zs.length;};
  for(const id of ids){const scores=reference.get(id);if(!scores)continue;const hi=side(high,scores),lo=side(low,scores);if(hi!==null&&lo!==null)values.push(hi-lo);}
  values.sort((a,b)=>a-b);
  const q=p=>{if(!values.length)return null;const i=(values.length-1)*p,j=Math.floor(i);return Math.round((values[j]+(values[Math.ceil(i)]-values[j])*(i-j))*1000)/1000;};
  return {reference_recordings:reference.size,high_axis_moods:high,low_axis_moods:low,covered:values.length,unknown:ids.length-values.length,min:q(0),p10:q(.1),median:q(.5),p90:q(.9),max:q(1),
    note:'Mean standardized high-mood affinity minus low-mood affinity relative to the full current calibrated library. Descriptive acoustic mood contrast, not physical loudness, validated arousal, probability, or an energy label.'};
}
export function queryArousalContrast(db,ids,expectedStamp){
  if(typeof expectedStamp!=='string'||!expectedStamp)return null;
  const stamp=db.prepare('SELECT mood_vocab_hash FROM audio_embedding_meta WHERE pk=1').get();
  if(stamp?.mood_vocab_hash!==expectedStamp)return null;
  return summarizeArousalContrast(db.prepare(`SELECT r.id,t.audio_mood_scores_json AS scores FROM clap2_recordings r JOIN tracks t ON t.id=r.id WHERE r.historical_state='complete' ORDER BY r.id`).iterate(),ids);
}
