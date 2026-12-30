// Maestro-fed radio test: the radio's own readers read Maestro's fields from a radio-shaped
// test database, and the radio's own facet planner decides what is still due. Nothing is
// computed here. The head facet must be settled, so the analyzer is not asked for it.
//
// Run with MAESTRO_RADIO_TEST_DB=<test library.db> (built by the Maestro pipeline tests).
// The test database is opened read-only. Without the variable the test is skipped.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { test } from 'node:test';
import { setHandle } from '../src/music/library-db/handle.js';
import { getTrack } from '../src/music/library-db/tracks.js';
import { FACET_SOURCE_SELECT, FACET_VERSIONS, deriveFacetRows, type FacetSourceRow } from '../src/music/library-db/facets.js';

const DB = process.env.MAESTRO_RADIO_TEST_DB ?? '';
// Navidrome IDs: California, Make a Smile for Me, Purple Rain.
const SEEDS = ['WAFegYJcnwK7jxcfT0OTRJ', 'RtMprHqySTbpsm5aeSnxax', '006ZU0x9ZIH5rznqUJDTO1'];

test('radio reads Maestro fields and does not re-analyse the head of Maestro tracks', { skip: !DB }, () => {
  const db = new Database(DB, { readonly: true, fileMustExist: true });
  setHandle({ db, embeddingDim: null });
  try {
    const report: Record<string, unknown> = {};
    for (const id of SEEDS) {
      const track = getTrack(id);
      assert.ok(track, `radio reader returns ${id}`);
      assert.ok(track.bpm !== null && track.musicalKey !== null, 'bpm and key come from Maestro');
      assert.equal(track.analysisVersion, 7, 'analysis version stamped by Maestro');

      const row = db
        .prepare(`SELECT id, ${FACET_SOURCE_SELECT} FROM tracks WHERE id = ?`)
        .get(id) as FacetSourceRow & { id: string };
      const derived = deriveFacetRows(row, true);
      const head = derived.find((f) => f.facet === 'head');
      assert.equal(head?.status, 'ok', `${track.title}: head settled, not due for analysis`);
      const due = derived
        .filter((f) => f.status !== 'ok' || f.version < FACET_VERSIONS[f.facet])
        .map((f) => `${f.facet}:${f.status}`);
      report[track.title] = { bpm: track.bpm, key: track.musicalKey, moods: track.moods, genres: track.genres, due };
    }
    const out = process.env.RADIO_READ_REPORT;
    if (out) writeFileSync(out, JSON.stringify(report, null, 2));
  } finally {
    setHandle({ db: null });
    db.close();
  }
});
