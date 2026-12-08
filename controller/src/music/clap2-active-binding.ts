// Read-only side of the future single-generation activation contract. Merely
// importing the CLAP2 tables does not activate them. No writer or settings
// surface exists here; the integrated cutover will own the transaction.
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import type { Clap2SearchBinding } from './clap2-sound-search.js';

export interface Clap2ActivationBinding extends Clap2SearchBinding { activationToken: string }

interface BindingDb {
  name: string;
  prepare(sql: string): { get(): unknown };
}
export function readClap2Activation(db: BindingDb, nonce: string): Clap2ActivationBinding | null {
  try {
    const active = acousticGeneration(db);
    if (active.kind !== 'clap2' || typeof active.token !== 'string' || !nonce || !db.name || db.name === ':memory:') return null;
    return { path: db.name, generation: CLAP2_GENERATION, activationToken: active.token, token: JSON.stringify([nonce, active.token]) };
  } catch { return null; } // no table on legacy installs, or an unreadable candidate
}
