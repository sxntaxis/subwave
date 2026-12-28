// A leaf module on purpose: stats.ts spells it into an index definition at
// load time, and tracks.ts reads it, so neither may import the other for it
// (the cycle left it uninitialised when stats.ts loaded first).
export const DAMAGED_DECODE_SQL = 'peak_db > 12 OR loudness_lufs > -3';
