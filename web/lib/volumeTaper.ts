// The slider's perceptual taper. Everything in the UI, the shortcuts and
// localStorage speaks POSITION (0..1, what the knob shows); only the audio
// element takes GAIN (0..1 amplitude). Convert at that boundary and nowhere else.
//
// Hearing is logarithmic: +10 dB sounds about twice as loud. Used raw as an
// amplitude, a position spends its top half on 6 dB and crams 5% -> 10% into
// another 6, so a comfortable level sits against the bottom stop. Linear in dB
// instead, every 5% step is the same 2.5 dB wherever the knob is.
//
// 50 dB rather than 60: -26 dB (the old "5%") lands mid-travel at 48%, and
// the floor is already below a quiet room. Under KNEE a straight line runs to an
// exact 0, so mute is silence and the pair stays invertible all the way down.

const RANGE_DB = 50;
const KNEE = 0.1;
const KNEE_GAIN = 10 ** ((RANGE_DB * (KNEE - 1)) / 20);

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Slider position to HTMLMediaElement amplitude. */
export function positionToGain(position: number): number {
  const p = clamp01(position);
  if (p < KNEE) return (p / KNEE) * KNEE_GAIN;
  return 10 ** ((RANGE_DB * (p - 1)) / 20);
}

/** Exact inverse of positionToGain. */
export function gainToPosition(gain: number): number {
  const g = clamp01(gain);
  if (g < KNEE_GAIN) return (g / KNEE_GAIN) * KNEE;
  return clamp01(1 + (20 * Math.log10(g)) / RANGE_DB);
}
