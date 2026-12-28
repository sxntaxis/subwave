import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeDirectorCatalogue, type LandscapeTrack } from '../src/music/director-catalogue-landscape.js';
import { EMPTY_AIRED_INDEX } from '../src/music/airing.js';
const at=Date.parse('2026-11-27T00:00:00Z');
const opts={at,history:EMPTY_AIRED_INDEX,recentIds:new Set<string>()};
test('whole cohort beyond preview, deduplicated by ID, exact joint counts',()=>{
  const rows=Array.from({length:1000},(_,i):LandscapeTrack=>({id:`private-${i}`,artist:'A',album:'B',durationSec:360,
    genres:i<20?['Jazz','jazz']:['rock'],moods:i<20?['warm']:['dark'],energy:i<20?'high':'low',bpm:i<20?120:80}));
  const s=summarizeDirectorCatalogue([...rows,rows[0]],opts);
  assert.equal(s.recordings,1000);assert.equal(s.known_duration_hours,100);assert.equal(s.tempo_bpm.median,80);
  assert.deepEqual(s.genre_energy.top,[{labels:['rock','low'],count:980},{labels:['jazz','high'],count:20}]);
  assert.equal(s.genre_editorial_mood.covered,1000); assert.equal(s.genres.covered,1000);
  assert.equal(s.artist_id_or_credit_groups,1); assert.equal(s.album_id_or_name_groups,1);
  assert.ok(!JSON.stringify(s).includes('private-'));
});
test('unknown measurements are not zeros; era provenance and vocal tri-state',()=>{
  const s=summarizeDirectorCatalogue([{id:'1',durationSec:0,bpm:NaN,year:2020,yearUntrusted:true,vocalRanges:null},
    {id:'2',durationSec:120,bpm:100,year:2020,originalYear:1969,yearUntrusted:true,vocalRanges:[]},
    {id:'3',duration:0,durationSec:240,vocalRanges:[{}],genres:['Jazz','fusion'],energy:'medium'}],opts);
  assert.equal(s.duration_covered,2);assert.equal(s.known_duration_hours,.1);assert.equal(s.tempo_bpm.covered,1);
  assert.deepEqual(s.decades.top,[{label:'1960s',count:1}]);assert.deepEqual(s.vocal_analysis,{instrumental:1,vocal:1,unknown:1});
  assert.deepEqual(s.stored_energy_labels,{low:0,medium:1,high:0,unknown:2});assert.equal(s.genre_energy.covered,1);
  assert.equal(s.rotation.unknown,3);assert.equal(s.rotation.no_recorded_airplay,0);assert.equal(s.clap2_storage_coverage,null);
});
test('history distinguishes missing history, recent starts and time bins; CLAP2 status separate',()=>{
  const tracks=[{id:'a',title:'Song',artist:'Artist'},{id:'b'},{id:'c'},{id:'d'},{id:'e'},{id:'f'}];
  const s=summarizeDirectorCatalogue(tracks,{at,history:{byId:new Map([['b',at-86400000*3],['c',at-86400000*10],['d',at-86400000*40],['f',at+1]]),byKey:new Map([['song|artist',at-1000]])},recentIds:new Set(['b','outside']),clap2:new Map([['a','complete'],['b','unavailable']])});
  assert.deepEqual(s.rotation,{recent_verified_start_ids:1,no_recorded_airplay:1,last_0_to_1_day:1,last_1_to_7_days:1,last_7_to_30_days:1,last_30_plus_days:1,unknown:1});
  assert.deepEqual(s.clap2_storage_coverage,{complete:1,explicitly_unavailable:1,unknown:4});
});
test('bounded projection is honest about omitted labels and handles empty cohort',()=>{
  const s=summarizeDirectorCatalogue(Array.from({length:100},(_,i)=>({id:String(i),genres:[`genre-${i}`],energy:'high'})),opts);
  assert.equal(s.genres.top.length,24);assert.equal(s.genres.distinct_labels,100);assert.equal(s.genres.omitted_labels,76);
  assert.equal(s.genre_energy.omitted_combinations,76);assert.equal(s.genre_energy.covered,100);
  const empty=summarizeDirectorCatalogue([],opts);assert.equal(empty.recordings,0);assert.equal(empty.tempo_bpm.median,null);
});
test('28k recordings counted without sample extrapolation',()=>{
  const s=summarizeDirectorCatalogue(Array.from({length:28172},(_,i)=>({id:`record-${i}`,genres:[i%2?'jazz':'rock'],moods:['warm'],energy:'medium',durationSec:200,bpm:110})),opts);
  assert.equal(s.recordings,28172);assert.equal(s.genre_energy.covered,28172);assert.equal(s.genre_energy.top[0].count,14086);
  assert.ok(JSON.stringify(s).length<10000);
});
