// The AIR log's machine line: the numbers the picker already computed, printed
// where an LLM sentence would go.
//
// A pool pick that fell back ("the model did not answer", "it named an id we do
// not have") has no prose to show, and the old sentinel — `fallback (LLM pick
// failed)` — was an error message wearing a reason's clothes: it said a CALL
// failed and nothing about the song. The picker already knows why the track is
// there: how its tempo and key sit against the track it follows, how close it
// is in CLAP audio space, and how long it had been off air. This module prints
// that instead.
//
// PURE on purpose — every input is a number the picker has on hand. That is what
// lets `scripts/pick-why.test.ts` pin the bands, and why the TWO consumers (the
// structured object the skin renders, and the one-line text the picks log and
// the booth log record) are composed here, once, so they cannot drift apart.
//
// The bands are NOT restated here: tempo and key compatibility come from
// music/mix.ts, the same functions `softRankByCompat` scored the pool with. A
// strip that disagreed with the ranker would be a second opinion wearing the
// first one's clothes.

import { bpmCompat, keyCompat } from './mix.js';

// Ink band, not colour: the skin is strictly black/white, so how strongly a chip
// is printed IS its compatibility reading. `plain` is for a chip that states a
// fact rather than a match (freshness).
export type PickWhyTone = 'match' | 'close' | 'loose' | 'clash' | 'plain';

export interface PickWhySignal {
  // Which fact this is; the skin owns the glyph and the label, so the payload
  // stays typography-free and one skin can read differently from another.
  key: 'bpm' | 'key' | 'clap' | 'fresh';
  // The fact itself: '144', '7A→4B', '45%', '48d', 'NEW'.
  value: string;
  // Direction and size, present only when `value` is a MOVE: '▲6%'.
  delta?: string;
  tone: PickWhyTone;
}

export interface PickWhy {
  // `auto` = broadcast automation made this pick (no model in the loop). Kept as
  // a field rather than a chip so a future `dj` tier can print a different head
  // without a second payload shape.
  mode: 'auto';
  signals: PickWhySignal[];
}

export interface PickWhyInput {
  // The track being followed: its tempo and its ENDING key.
  anchorBpm?: number | null;
  anchorKey?: string | null;
  // The pick: its tempo and its OPENING key.
  bpm?: number | null;
  key?: string | null;
  // CLAP2 audio-to-audio cosine against the anchor, 0..1.
  similarity?: number | null;
  // Whole days since this track last aired. null = unknown (no airing history).
  daysSinceAired?: number | null;
  // True only when the station provably never aired it (an unknown history is
  // not the same claim, and must not print NEW).
  neverAired?: boolean;
}

// The tempo move the ranker scored, as a signed percentage.
//
// The fold is the point: `bpmCompat` treats 72 and 144 as the same pulse, so a
// 72 after a 144 has to read ▲0% — measured raw it would print ▼50%, a collapse
// the picker never saw and the mix will never hear. Same half/double candidates,
// same order of preference (nearest wins).
export function tempoDeltaPercent(anchor: number | null | undefined, bpm: number | null | undefined): number | null {
  if (!anchor || !bpm || anchor <= 0 || bpm <= 0) return null;
  let best = bpm;
  let bestErr = Math.abs(anchor - bpm) / anchor;
  for (const folded of [bpm * 2, bpm / 2]) {
    const err = Math.abs(anchor - folded) / anchor;
    if (err < bestErr) {
      best = folded;
      bestErr = err;
    }
  }
  return ((best - anchor) / anchor) * 100;
}

// The picker's own compatibility bands, read off a 0..1 score.
function compatTone(score: number): PickWhyTone {
  if (score >= 1) return 'match';
  if (score >= 0.6) return 'close';
  if (score >= 0.3) return 'loose';
  return 'clash';
}

// CLAP cosines cluster high (two random tracks off this library sit near .60),
// so the bands are the measured ones, not an intuition about "0.5 = halfway".
function similarityTone(cosine: number): PickWhyTone {
  if (cosine >= 0.6) return 'match';
  if (cosine >= 0.45) return 'close';
  if (cosine >= 0.3) return 'loose';
  return 'clash';
}

function signedPercent(percent: number): string | undefined {
  const rounded = Math.round(Math.abs(percent));
  // A move smaller than a percent is not a move; saying ▲0% invites the reader
  // to look for a change that is not there.
  if (rounded === 0) return undefined;
  return `${percent > 0 ? '▲' : '▼'}${rounded}%`;
}

export function buildPickWhy(input: PickWhyInput): { why: PickWhy; text: string } {
  const signals: PickWhySignal[] = [];

  if (typeof input.bpm === 'number' && Number.isFinite(input.bpm) && input.bpm > 0) {
    const delta = tempoDeltaPercent(input.anchorBpm, input.bpm);
    signals.push({
      key: 'bpm',
      value: String(Math.round(input.bpm)),
      // No anchor tempo = no claim about a move, so no arrow.
      delta: delta == null ? undefined : signedPercent(delta),
      tone: input.anchorBpm ? compatTone(bpmCompat(input.anchorBpm, input.bpm)) : 'plain',
    });
  }

  if (input.key) {
    const move = input.anchorKey && input.anchorKey !== input.key
      ? `${input.anchorKey}→${input.key}`
      : input.key;
    signals.push({
      key: 'key',
      value: move,
      tone: input.anchorKey ? compatTone(keyCompat(input.anchorKey, input.key)) : 'plain',
    });
  }

  if (typeof input.similarity === 'number' && Number.isFinite(input.similarity)) {
    const percent = Math.round(Math.max(0, Math.min(1, input.similarity)) * 100);
    signals.push({ key: 'clap', value: `${percent}%`, tone: similarityTone(input.similarity) });
  }

  if (input.neverAired) {
    signals.push({ key: 'fresh', value: 'NEW', tone: 'match' });
  } else if (typeof input.daysSinceAired === 'number' && Number.isFinite(input.daysSinceAired)) {
    const days = Math.max(0, Math.round(input.daysSinceAired));
    // 14 days is the freshness horizon the ranker ramps over, so "fully fresh"
    // is a real threshold rather than a decorative one.
    signals.push({ key: 'fresh', value: `${days}d`, tone: days >= 14 ? 'match' : 'plain' });
  }

  // Labels are the log's, not the skin's: the skin draws an icon and the value
  // alone, while this line is what /admin/debug and state/picks.log record.
  const labels: Record<PickWhySignal['key'], string> = { bpm: 'BPM', key: 'KEY', clap: 'CLAP', fresh: 'FRESH' };
  const text = ['AUTO', ...signals.map(s => `${labels[s.key]} ${s.value}${s.delta ? ` ${s.delta}` : ''}`)]
    .join(' · ');
  return { why: { mode: 'auto', signals }, text };
}
