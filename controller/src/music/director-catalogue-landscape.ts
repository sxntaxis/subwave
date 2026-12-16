// Full observed repertoire statistics, not a queue admission contract.
// No vectors, recording IDs or raw paths in the model-facing projection.
import { resolveEraYear } from './era-year.js';
import { trackLengthSeconds } from './track-floor.js';
import { hasAiringHistory, lastAiredMsOf, type AiredIndex } from './airing.js';

export interface LandscapeTrack {
  id: string; title?: string | null; artist?: string | null; album?: string | null;
  artistId?: string | null; albumId?: string | null;
  duration?: number | null; durationSec?: number | null;
  year?: number | string | null; originalYear?: number | null;
  yearUntrusted?: boolean | null; isCompilation?: boolean | null;
  genres?: (string | { name?: string | null })[] | null; genre?: string | null;
  moods?: string[] | null; energy?: string | null; vocalRanges?: unknown[] | null;
  bpm?: number | null; musicalKey?: string | null; loudnessLufs?: number | null;
}
export type AcousticCoverage = ReadonlyMap<string, 'complete' | 'unavailable'>;
const label = (s: unknown) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, ' ').trim().toLowerCase() : '';
function labels(xs: readonly unknown[]) { return [...new Set(xs.map(label).filter(Boolean))]; }
function genreLabels(t: LandscapeTrack) {
  const tags = labels((Array.isArray(t.genres) ? t.genres : []).map(g => typeof g === 'string' ? g : g?.name));
  return tags.length ? tags : labels([t.genre]);
}
function increment(map: Map<string, number>, k: string) { map.set(k, (map.get(k) ?? 0) + 1); }
function distribution(counts: Map<string, number>, covered: number, cap: number) {
  const sorted = [...counts].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]));
  return { covered, distinct_labels: sorted.length, top: sorted.slice(0,cap).map(([name,count]) => ({ label:name.slice(0,100), count })),
    omitted_labels: Math.max(0,sorted.length-cap) };
}
function numeric(values: number[]) {
  values.sort((a,b) => a-b);
  const q = (p:number) => { const i=(values.length-1)*p, lo=Math.floor(i), hi=Math.ceil(i);
    return Math.round((values[lo]+(values[hi]-values[lo])*(i-lo))*100)/100; };
  return { covered: values.length, min:values[0]??null, p10:values.length?q(.1):null,
    median:values.length?q(.5):null, p90:values.length?q(.9):null, max:values.at(-1)??null };
}
const finite = (v:unknown): v is number => typeof v==='number' && Number.isFinite(v);

export function uniqueLandscapeTracks<T extends LandscapeTrack>(rows: readonly T[]): T[] {
  const unique = new Map<string,T>();
  for(const row of rows) if(typeof row?.id==='string' && row.id && !unique.has(row.id)) unique.set(row.id,row);
  return [...unique.values()];
}

export function summarizeDirectorCatalogue(rows: readonly LandscapeTrack[], options: {
  at: number; history: AiredIndex; recentIds: ReadonlySet<string>; clap2?: AcousticCoverage | null;
}) {
  const tracks = uniqueLandscapeTracks(rows);
  const genre = new Map<string,number>(), mood = new Map<string,number>(), keys = new Map<string,number>(), decades = new Map<string,number>();
  const genreEnergy = new Map<string,number>(), genreMood = new Map<string,number>();
  const artists = new Set<string>(), albums = new Set<string>();
  const bpm:number[]=[], loudness:number[]=[];
  const energy = {low:0,medium:0,high:0,unknown:0};
  const vocals = {instrumental:0,vocal:0,unknown:0};
  let genreCovered=0,moodCovered=0,keyCovered=0,yearCovered=0,artistCovered=0,albumCovered=0,durationCovered=0,seconds=0,jointCovered=0,moodJointCovered=0;
  let recent=0,notRecorded=0,withinDay=0,withinWeek=0,withinMonth=0,older=0,airUnknown=0;
  let clapComplete=0,clapUnavailable=0,clapUnknown=0;
  const airingKnown=hasAiringHistory(options.history) && Number.isFinite(options.at);
  for(const t of tracks) {
    const a=label(t.artist), al=label(t.album);
    if(a || t.artistId) { artistCovered++; artists.add(t.artistId?`id:${t.artistId}`:`name:${a}`); }
    if(al || t.albumId) { albumCovered++; albums.add(t.albumId?`id:${t.albumId}`:`name:${a}|${al}`); }
    const d=trackLengthSeconds(t); if(d!==null){ durationCovered++; seconds+=d; }
    const y=resolveEraYear(t.year,t.originalYear,t.yearUntrusted??t.isCompilation);
    if(y!==null){ yearCovered++; increment(decades,`${Math.floor(y/10)*10}s`); }
    if(finite(t.bpm)&&t.bpm>0)bpm.push(t.bpm);
    if(finite(t.loudnessLufs))loudness.push(t.loudnessLufs);
    const key=label(t.musicalKey); if(key){keyCovered++;increment(keys,key);}
    const e=t.energy==='low'||t.energy==='medium'||t.energy==='high'?t.energy:'unknown'; energy[e]++;
    vocals[Array.isArray(t.vocalRanges)?(t.vocalRanges.length?'vocal':'instrumental'):'unknown']++;
    const gs=genreLabels(t), ms=labels(Array.isArray(t.moods)?t.moods:[]);
    if(gs.length)genreCovered++; if(ms.length)moodCovered++;
    for(const g of gs)increment(genre,g); for(const m of ms)increment(mood,m);
    if(gs.length&&e!=='unknown'){jointCovered++;for(const g of gs)increment(genreEnergy,JSON.stringify([g,e]));}
    if(gs.length&&ms.length){moodJointCovered++;for(const g of gs)for(const m of ms)increment(genreMood,JSON.stringify([g,m]));}
    if(options.recentIds.has(t.id))recent++;
    if(!airingKnown)airUnknown++;
    else {
      const at=lastAiredMsOf(t,options.history);
      if(at===null)notRecorded++;
      else if(!finite(at)||at>options.at)airUnknown++;
      else { const days=(options.at-at)/86400000; if(days<1)withinDay++;else if(days<7)withinWeek++;else if(days<30)withinMonth++;else older++; }
    }
    const status=options.clap2?.get(t.id);
    if(status==='complete')clapComplete++;else if(status==='unavailable')clapUnavailable++;else clapUnknown++;
  }
  const joint = (map:Map<string,number>,covered:number,cap:number) => {
    const ranked=[...map].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
    return { covered, top:ranked.slice(0,cap).map(([k,count])=>({ labels:(JSON.parse(k) as string[]).map(s=>s.slice(0,100)),count })), omitted_combinations:Math.max(0,ranked.length-cap) };
  };
  return {
    recordings:tracks.length, artist_id_or_credit_groups:artists.size, artist_covered:artistCovered,
    album_id_or_name_groups:albums.size, album_covered:albumCovered,
    known_duration_hours:Math.round(seconds/3600*100)/100,duration_covered:durationCovered,
    tempo_bpm:numeric(bpm), integrated_loudness_lufs:numeric(loudness),
    keys:distribution(keys,keyCovered,24), decades:distribution(decades,yearCovered,20),
    genres:distribution(genre,genreCovered,24), editorial_moods:distribution(mood,moodCovered,20), stored_energy_labels:energy,
    vocal_analysis:vocals, genre_energy:joint(genreEnergy,jointCovered,24), genre_editorial_mood:joint(genreMood,moodJointCovered,24),
    rotation:{ recent_verified_start_ids:recent, no_recorded_airplay:notRecorded, last_0_to_1_day:withinDay,
      last_1_to_7_days:withinWeek,last_7_to_30_days:withinMonth,last_30_plus_days:older, unknown:airUnknown },
    clap2_storage_coverage:options.clap2?{complete:clapComplete,explicitly_unavailable:clapUnavailable,unknown:clapUnknown}:null,
    note:'All distinct observed recording IDs in this scope, no sample extrapolation. covered counts recordings; multi-label counts can overlap. Omitted labels/combinations are not absent. Energy is a stored label, not measured CLAP2 arousal. Rotation is observed history, not a next-pick restriction. Group counts may mix identity and credit fallback.',
  };
}
