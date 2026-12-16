// Requires the controller's actual better-sqlite3 and sqlite-vec dependencies.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { readClap2Activation } from '../src/music/clap2-active-binding.js';
import { acousticGeneration } from '../src/music/library-db/acoustic-generation.mjs';
import { queryClap2Knn } from '../src/music/clap2-sound-search.js';
import { journeyBinding, buildBoundWaypoints, searchJourneyWaypoint } from '../src/music/journey-binding.js';
const basis=(i:number)=>Array.from({length:640},(_,j)=>i===j?1:0);
test('native journey query selects destination, respects exclusions, and rejects retired results',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'clap2-journey-'));
  const db=new Database(join(dir,'library.db'));
  try {
    sqliteVec.load(db);
    db.exec(`CREATE TABLE clap2_generation(singleton INTEGER PRIMARY KEY,generation_id TEXT);
      CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT);
      CREATE VIRTUAL TABLE clap2_identity_vectors USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[640] distance_metric=cosine);`);
    db.prepare('INSERT INTO clap2_generation VALUES (1,?)').run(CLAP2_GENERATION);
    db.prepare('INSERT INTO clap2_activation VALUES (1,?,?)').run(CLAP2_GENERATION,'initial');
    const put=db.prepare('INSERT INTO clap2_identity_vectors VALUES (?,?)');
    put.run('start',Buffer.from(new Float32Array(basis(0)).buffer));
    put.run('destination',Buffer.from(new Float32Array(basis(1)).buffer));
    put.run('other',Buffer.from(new Float32Array(basis(2)).buffer));
    const current=()=>journeyBinding(acousticGeneration(db),'fixture');
    const waypoint=buildBoundWaypoints(current()!,basis(0),basis(1),2)![1];
    const search=async()=>{
      const binding=readClap2Activation(db,'fixture')!;
      const hits=await queryClap2Knn(binding,{generation:binding.generation,values:new Float32Array(waypoint.values)},1,new Set(['start']),20_000);
      assert.ok(hits); return hits;
    };
    const hits=await searchJourneyWaypoint(waypoint,current,search);
    assert.equal(hits[0]?.id,'destination');
    const stale=await searchJourneyWaypoint(waypoint,current,async()=>{
      const found=await search();db.prepare('UPDATE clap2_activation SET activation_token=?').run('retired');return found;
    });
    assert.deepEqual(stale,[]);
    assert.deepEqual(await searchJourneyWaypoint(waypoint,current,async()=>{throw Error('retired waypoint reached worker')}),[]);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
