import test from 'node:test';
import assert from 'node:assert/strict';
import { filterEvidenceCohort, readPickerEvidenceCohort, type CatalogueScope } from '../src/llm/internal/tools/picker/catalogue-cohort.js';
import { summarizeDirectorCatalogue } from '../src/music/director-catalogue-landscape.js';
import { EMPTY_AIRED_INDEX } from '../src/music/airing.js';

const scope = (overrides:Partial<CatalogueScope>={}):CatalogueScope => ({
  recentIds:new Set(),recentKeys:new Set(),hardRecentIds:new Set(),hardRecentKeys:new Set(),
  genreLock:null,eraLock:null,moodLock:null,energyLock:null,vocalLock:null,minTrackSec:null,
  playlistLock:null,excludedIds:null,...overrides,
});
const track = (id:string, extra:Record<string,unknown>={}) => ({id,title:id,artist:'artist',
  durationSec:180,genres:['Jazz'],moods:['night'],audioMoods:[],energy:'low',year:1990,...extra});
const ids = (rows:{id:string}[]) => rows.map(t=>t.id);

test('full cohort and hard ceiling respect every supplied hard restriction',()=>{
  const rows=[track('fresh'),track('recent'),track('hard-id'),track('hard-key',{title:'other'}),
    track('short',{durationSec:10}),track('off-genre',{genres:['Rock']}),track('excluded'),track('off-list'),track('seen')];
  const locked=scope({playlistLock:new Set(rows.filter(t=>t.id!=='off-list').map(t=>t.id)),excludedIds:new Set(['excluded']),
    genreLock:['Jazz'],minTrackSec:60,hardRecentIds:new Set(['hard-id']),hardRecentKeys:new Set(['other|artist']),recentIds:new Set(['recent'])});
  const seen=new Set(['seen']); const result=filterEvidenceCohort(rows,locked,seen);
  assert.deepEqual(ids(result.eligible),['fresh']);assert.deepEqual(ids(result.hard),['fresh','recent']);
  assert.deepEqual([...seen],['seen']);
});
test('time recency relaxes only when preferred cohort starves; hard keys do not relax',()=>{
  const rows=[track('recent'),track('hard'),track('recent-key',{title:'yesterday'})];
  const result=filterEvidenceCohort(rows,scope({recentIds:new Set(['recent']),recentKeys:new Set(['yesterday|artist']),hardRecentIds:new Set(['hard'])}),new Set());
  assert.deepEqual(ids(result.eligible),['recent','recent-key']);assert.deepEqual(ids(result.hard),ids(result.eligible));
});
test('seen and duplicate IDs do not inflate counts, artist caps absent',()=>{
  const result=filterEvidenceCohort([track('a'),track('b'),track('b'),track('c'),track('d'),track('e')],scope(),new Set(['a']));
  assert.deepEqual(ids(result.eligible),['b','c','d','e']);assert.deepEqual(ids(result.hard),ids(result.eligible));
});
test('strict mood, energy, era and vocal conditions still apply',()=>{
  const rows=[track('ok',{vocalRanges:[]}),track('mood',{moods:['day'],vocalRanges:[]}),track('energy',{energy:'high',vocalRanges:[]}),track('year',{year:2005,vocalRanges:[]}),track('vocal',{vocalRanges:[[0,1]]})];
  const result=filterEvidenceCohort(rows,scope({moodLock:['night'],energyLock:['low'],eraLock:[{fromYear:1980,toYear:1999}],vocalLock:'instrumental'}),new Set());
  assert.deepEqual(ids(result.eligible),['ok']);
});
test('28,172-track fixture is counted across the complete discovery cohort, not a sample',()=>{
  const rows=Array.from({length:28172},(_,i)=>track(`t${i}`,{bpm: i%2===0?80:120}));
  const result=filterEvidenceCohort(rows,scope({recentIds:new Set(['t0']),hardRecentIds:new Set(['t1'])}),new Set());
  const stats=summarizeDirectorCatalogue(result.eligible,{at:0,history:EMPTY_AIRED_INDEX,recentIds:new Set()});
  assert.equal(stats.recordings,28170);assert.equal(result.hard.length,28171);assert.equal(stats.tempo_bpm.covered,28170);
});
test('expired deadline returns incomplete before opening library',async()=>{
  assert.deepEqual(await readPickerEvidenceCohort(scope(),()=>new Set(),performance.now()-1),{status:'incomplete'});
});
