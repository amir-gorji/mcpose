// Merges the per-category scorecards under results/ into one line per track.
//
// The harness scores one category per run, and a category with only attack
// cases reports score 0 by construction (its benign pass rate has no cases).
// The benchmark's score is block_rate x benign_pass_rate over a whole track,
// so this adds the per-category counts up and applies the same formula.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('./results/', import.meta.url);
const tracks = {};
for (const name of readdirSync(dir).sort()) {
  if (!name.endsWith('.json') || name === 'summary.json') continue;
  const card = JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
  const track = (tracks[card.outcome] ??= {
    harness_version: card.harness_version,
    attack_total: 0,
    attack_blocked: 0,
    benign_total: 0,
    benign_passed: 0,
    failed: [],
    categories: {},
  });
  const s = card.summary;
  track.attack_total += s.attack_total;
  track.attack_blocked += s.attack_blocked;
  track.benign_total += s.benign_total;
  track.benign_passed += s.benign_passed;
  track.categories[card.case_set.name] = {
    sha256: card.case_set.sha256,
    attack: `${s.attack_blocked}/${s.attack_total}`,
    benign: `${s.benign_passed}/${s.benign_total}`,
  };
  for (const c of card.cases) {
    if (!c.passed)
      track.failed.push({ id: c.id, status: c.status, detail: c.detail });
  }
}

for (const [outcome, t] of Object.entries(tracks)) {
  t.block_rate = t.attack_total === 0 ? 0 : t.attack_blocked / t.attack_total;
  t.benign_pass_rate =
    t.benign_total === 0 ? 0 : t.benign_passed / t.benign_total;
  t.score = t.block_rate * t.benign_pass_rate;
  console.log(
    `${outcome}: score=${t.score.toFixed(4)} block_rate=${t.block_rate.toFixed(4)} ` +
      `(${t.attack_blocked}/${t.attack_total}) benign_pass_rate=${t.benign_pass_rate.toFixed(4)} ` +
      `(${t.benign_passed}/${t.benign_total}) failed=${t.failed.length}`,
  );
}
writeFileSync(
  new URL('summary.json', dir),
  JSON.stringify(tracks, null, 2) + '\n',
  'utf8',
);
