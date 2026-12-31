import { readFileSync } from 'node:fs';

export type {
  Checkpoint,
  ExportedPayload,
  LedgerRecord,
  PayloadPart,
} from './ledger/format.js';
export type { OpenAction, TrailCounts } from './tally.js';
export {
  type Exported,
  type MismatchKind,
  type TrailFailure,
  type TrailReport,
  verifyTrail,
  type VerifyOptions,
  type VerifyResult,
} from './verify.js';

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** The version of this package, as published. */
export const version: string = manifest.version;
