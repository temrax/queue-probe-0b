/**
 * Synthetic Stage 0b CI probe script (`.github/workflows/ci.yml`), zero external dependencies.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8' }).trim();
const phase = process.argv[2];
const head = git('rev-parse', 'HEAD');
assert.equal(head, process.env.GITHUB_SHA, 'Checked-out HEAD must equal GITHUB_SHA');

if (phase === 'plan') {
  const parents = git('rev-list', '--parents', '-n', '1', head).split(/\s+/u).filter(Boolean);
  const tree = git('rev-parse', `${head}^{tree}`);
  const ev = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const record = {
    schema: 'stage0b-ci-plan-v1',
    timestamp_utc: new Date().toISOString(),
    event: process.env.GITHUB_EVENT_NAME,
    candidate_sha: head,
    parents,
    tree_sha: tree,
    workflow_sha: process.env.GITHUB_WORKFLOW_SHA ?? null,
    workflow_ref: process.env.GITHUB_WORKFLOW_REF ?? null,
    run_id: String(process.env.GITHUB_RUN_ID ?? ''),
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT ?? 1),
    event_base_sha: ev?.merge_group?.base_sha ?? ev?.pull_request?.base?.sha ?? null,
  };
  const outDir = join(process.env.RUNNER_TEMP || '/tmp', 'ci-evidence');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'ci-plan.json'), JSON.stringify(record, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `planned_sha=${head}\n`);
  }
} else if (phase === 'gate') {
  assert.equal(process.env.PLAN_RESULT, 'success', 'CI plan job must succeed');
  assert.equal(process.env.PLANNED_SHA, process.env.GITHUB_SHA, 'Planned SHA must match GITHUB_SHA');
} else {
  throw new Error(`Unknown phase: ${phase}`);
}
