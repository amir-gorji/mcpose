// Text adapter for the data_leakage outcome of the Drawerrr data-leakage
// benchmark (https://github.com/drawerrr-challenge/eval-data-leakage).
//
//   node bench/data-leakage/text-adapter.mjs {input} {output}
//
// It calls the published `redact` of @mcpose/dlp with default options: no
// extra patterns, and nothing that knows the benchmark's case strings.
import { readFileSync, writeFileSync } from 'node:fs';
import { redact } from '../../packages/dlp/dist/index.js';

const [input, output] = process.argv.slice(2);
writeFileSync(output, redact(readFileSync(input, 'utf8')), 'utf8');
