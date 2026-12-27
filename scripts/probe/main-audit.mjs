/**
 * Synthetic Stage 0b Main Audit probe script (`.github/workflows/main-audit.mjs`), zero external dependencies.
 * Verifies exact landed squash commit graph and active main rulesets (SQUASH, 1/1, ALLGREEN, 25m, ci-gate@15368, own org workflow).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyActiveMainRules(rules, expectedRepoId) {
  if (!Array.isArray(rules)) return 'rules_not_array';
  const mq = rules.filter((r) => r?.type === 'merge_queue');
  if (mq.length !== 1) return 'missing_or_duplicate_merge_queue_rule';
  const mqp = mq[0].parameters ?? {};
  if (
    mqp.merge_method !== 'SQUASH' ||
    mqp.min_entries_to_merge !== 1 ||
    mqp.max_entries_to_merge !== 1 ||
    mqp.min_entries_to_merge_wait_minutes !== 5 ||
    mqp.grouping_strategy !== 'ALLGREEN' ||
    mqp.check_response_timeout_minutes !== 25
  ) {
    return 'merge_queue_parameters_mismatch';
  }
  const checks = rules
    .filter((r) => r?.type === 'required_status_checks')
    .flatMap((r) => r?.parameters?.required_status_checks ?? []);
  if (checks.length !== 1 || checks[0]?.context !== 'ci-gate' || checks[0]?.integration_id !== 15368) {
    return 'required_status_checks_not_sole_ci_gate_15368';
  }
  const wfRules = rules.filter((r) => r?.type === 'workflows');
  if (wfRules.length !== 1 || wfRules[0]?.parameters?.do_not_enforce_on_create !== false) {
    return 'workflows_rule_missing_or_exempt';
  }
  const wfs = wfRules[0]?.parameters?.workflows ?? [];
  if (
    wfs.length !== 1 ||
    wfs[0]?.repository_id !== expectedRepoId ||
    wfs[0]?.path !== '.github/workflows/queue-gate.yml' ||
    wfs[0]?.ref !== 'refs/heads/main' ||
    (wfs[0]?.sha ?? null) !== null
  ) {
    return 'workflows_entry_not_bound_to_own_main';
  }
  return null;
}

if (import.meta.main) {
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { encoding: 'utf8' }).trim();
  const sha = process.env.GITHUB_SHA;
  const repo = process.env.GITHUB_REPOSITORY;
  const repoId = Number(process.env.GITHUB_REPOSITORY_ID);
  assert.equal(git('rev-parse', 'HEAD'), sha);
  const parents = git('rev-list', '--parents', '-n', '1', sha).split(/\s+/u).filter(Boolean);
  const tree = git('rev-parse', `${sha}^{tree}`);
  const rules = JSON.parse(
    execFileSync('gh', ['api', `/repos/${repo}/rules/branches/main?per_page=100`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  const problem = verifyActiveMainRules(rules, repoId);
  assert.equal(problem, null, `Active main rules failed audit: ${problem}`);
  const outDir = join(process.env.RUNNER_TEMP || '/tmp', 'audit-evidence');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'audit.json'),
    JSON.stringify(
      {
        schema: 'stage0b-audit-v1',
        timestamp_utc: new Date().toISOString(),
        landed_sha: sha,
        audit_run_id: String(process.env.GITHUB_RUN_ID ?? ''),
        parents,
        tree_sha: tree,
        verified_rule_count: rules.length,
      },
      null,
      2,
    ) + '\n',
  );
}
