// Score stored audio vectors against CLAP mood text vectors and blend scores with metadata
// tags at retrieval. Missing vectors, backend capability, or failed requests log and skip.

import crypto from 'node:crypto';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import { getClap2RuntimeEncoder } from './clap2-runtime-encoder.js';
import { clap2MoodHash, publishClap2Moods, scoreClap2Moods } from './clap2-derived-evidence.js';
import type { AcousticVector } from './clap2-temporal.js';
import * as db from './library-db.js';
import { moodVocab, moodPromptFor } from '../settings.js';
import { makeEventLogger } from './tagger-progress.js';
import { CALIBRATION_VERSION, selectAudioMoods, type MoodBaselines } from './audio-calibration.js';
import {
  relabelAllFromStoredScores,
  runZeroShotPass,
  type ZeroShotSpec,
  type ZeroShotStats,
} from './audio-zero-shot.js';

const logEvent = makeEventLogger('audio-moods');

// Prompt for one mood: its operator-edited CLAP sound-description
// (settings.moods[].clapPrompt), or the bare word. CLAP was trained on audio
// captions, so "how it sounds" phrasing scores far better. Changing a prompt
// changes moodVocabHash() and re-scores the library on the next pass.
function moodPrompt(mood: string): string {
  return moodPromptFor(mood);
}

// Hash of the vocabulary + prompts the stored audio_moods were scored with,
// kept in audio_embedding_meta.mood_vocab_hash; a mismatch re-scores every
// vector-carrying track.
export function moodVocabHash(vocab: readonly string[] = moodVocab()): string {
  const h = crypto.createHash('sha256');
  for (const m of vocab) h.update(`${m}=${moodPrompt(m)}|`);
  return h.digest('hex').slice(0, 16);
}

// Top audio moods on the RAW cosine axis, no per-mood calibration — where a
// library too small for baselines also lands. Live passes go through
// selectAudioMoods with baselines.
export function topAudioMoods(
  scores: Record<string, number>,
  { max = 3, margin = 0.05 }: { max?: number; margin?: number } = {},
): string[] {
  return selectAudioMoods(scores, null, { max, margin });
}

export type AudioMoodStats = ZeroShotStats;

const MOOD_PASS: ZeroShotSpec = {
  tag: 'audio-moods',
  logEvent,
  version: CALIBRATION_VERSION,
  vocabHash: () => moodVocabHash(),
  vocab: () => {
    const labels = moodVocab();
    return { labels, prompts: labels.map(moodPrompt) };
  },
  readState: db.getAudioMoodVocabHash,
  writeState: db.setAudioMoodVocabHash,
  idsNeedingScores: db.idsNeedingAudioMoods,
  writeScores: db.setTrackAudioMoodScoresBulk,
  iterateScores: db.iterateAudioMoodScores,
  pageScores: db.pageAudioMoodScores,
  writeLabels: (rows) =>
    db.setRelabelledTrackAudioMoodLabelsBulk(rows.map(({ id, labels }) => ({ id, moods: labels }))),
  writeNewLabels: (rows) =>
    db.setNewTrackAudioMoodLabelsBulk(rows.map(({ id, labels }) => ({ id, moods: labels }))),
  writeRelabelledNewLabels: (rows) =>
    db.setRelabelledNewTrackAudioMoodLabelsBulk(rows.map(({ id, labels }) => ({ id, moods: labels }))),
  select: (scores, baselines) => selectAudioMoods(scores, baselines),
  say: {
    relabelled: (count, calibrated) =>
      `Re-derived audio mood labels for ${count.toLocaleString('en-GB')} tracks ` +
      `(per-mood calibration${calibrated ? '' : ' unavailable — library too small, raw selection'})`,
    towerFailed:
      'Text embedding failed even though the backend reports a CLAP text tower — check the analyzer container logs; skipping audio moods',
    noTower: 'Backend has no CLAP text tower — skipping audio moods (ANALYZER_HEAVY=1 enables it)',
    scoring: (count, vocabChanged) =>
      `Scoring audio moods for ${count.toLocaleString('en-GB')} tracks` +
      (vocabChanged ? ' (vocabulary changed — full re-score)' : '') + '…',
    scored: (count, calibrated) =>
      `Audio moods scored — ${count.toLocaleString('en-GB')} tracks` +
      (calibrated ? ' (per-mood calibration applied)' : ' (uncalibrated — library too small)'),
  },
};

// Re-derive mood labels from the cosines already on disk.
export function relabelFromStoredScores(baselines: MoodBaselines | null): number {
  return relabelAllFromStoredScores(MOOD_PASS, baselines);
}

// Full recalibration on a new generation, prompt vocabulary or admitted
// catalogue revision. No reuse of historical cosines or cross-model labels.
async function runClap2MoodPass(token: string): Promise<AudioMoodStats> {
  const handle = db.requireDb();
  const nonce = db.getDbNonce();
  const vocab = moodVocab();
  const prompts = vocab.map(moodPrompt);
  const hash = moodVocabHash(vocab);
  const scope = db.audioVectorCount();
  const skipped = (reason: string): AudioMoodStats => ({ scored: 0, scope, skipped: reason });
  if (!scope || !vocab.length) return skipped('no CLAP2 vectors or moods');
  if (db.getAudioMoodVocabHash() === clap2MoodHash(hash,token,true)) return skipped('already calibrated');
  const encoder = getClap2RuntimeEncoder();
  if (!encoder) return skipped('CLAP2 text encoder unavailable');
  const queries: AcousticVector[] = [];
  const stillCurrent = () => db.getDb() === handle && db.getDbNonce() === nonce &&
    acousticGeneration(handle).token === token && moodVocabHash() === hash;
  const deadline = Date.now() + 10 * 60_000;
  for (let i=0;i<prompts.length;i+=64) {
    if (!stillCurrent() || Date.now() >= deadline) return skipped('CLAP2 mood inputs changed or expired');
    const batch = prompts.slice(i,i+64);
    const encoded = await encoder.text(batch, deadline-Date.now());
    if (!encoded.ok || encoded.value.length !== batch.length) return skipped('CLAP2 text embedding failed');
    queries.push(...encoded.value.map(row=>row.vector));
  }
  if (!stillCurrent()) return skipped('CLAP2 mood inputs changed');
  const result = scoreClap2Moods(db.allAudioVectors(),vocab,queries);
  if (!stillCurrent() || !publishClap2Moods(handle,token,hash,result)) return skipped('CLAP2 mood inputs changed');
  return { scored: result.rows.length, scope, skipped: null, relabelled: result.rows.length, calibrated: result.calibrated };
}

export async function runAudioMoodPass(): Promise<AudioMoodStats> {
  const active = acousticGeneration(db.requireDb());
  if (active.kind === 'clap2' && active.token) return runClap2MoodPass(active.token);
  if (active.kind !== 'legacy') return { scored: 0, scope: 0, skipped: 'acoustic generation unavailable' };
  return runZeroShotPass(MOOD_PASS);
}
