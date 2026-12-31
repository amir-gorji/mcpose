// Loaded into the processes of a case that advances the clock. It moves the
// wall clock by the number of milliseconds in a file, which is read each time.
// The monotonic clock and the timers stay as they are.
import { readFileSync } from 'node:fs';

const file = process.env.EVIDENCE_CLOCK_FILE;
const RealDate = Date;
const now = () => RealDate.now() + Number(readFileSync(file, 'utf8'));

globalThis.Date = class Date extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(now());
    else super(...args);
  }

  static now() {
    return now();
  }
};
