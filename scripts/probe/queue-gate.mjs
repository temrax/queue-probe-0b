/**
 * Synthetic Stage 0b probe logic for .github/workflows/queue-gate.yml (Node and Python 3 standard libraries).
 * Imported directly by offline fixtures AND executed by `node scripts/probe/queue-gate.mjs <plan|gate>` in CI.
 *
 * Key safety invariants enforced:
 * 1. Candidate-bound directive resolution (Fixture 1): A directive file `cases/*.directive.json` applies to Q
 *    iff Q's immediate parent-relative diff `diff(Q^1, Q)` added/modified that exact file AND its blob OID in Q
 *    matches its blob OID in the queue entry's registered PR head `H` (where `diff(mergeBase(Q^1, H), H)` also
 *    added/modified it). Inherited files from A in Q2 or stale files from earlier cases on main have ZERO effect.
 * 2. Positive run-bound position-2 capture barrier (Fixture 2): Predecessor A never releases on a generic
 *    `in_progress` check-run alone; A requires B's sanitized run-bound marker (`p-marker.json`) proving B captured
 *    `E2` at `position === 2` behind `predecessor_entry_id === E1` (`predecessor_sha === Q1`), bound to `Q2` and
 *    B's active `(run_id, attempt)` whose `gate` job is currently `in_progress` and whose `ci-gate` (`app 15368`) succeeded.
 * 3. Exact entry/candidate survival & non-transferability (Fixture 3): `gate` binds `(GITHUB_SHA == Q, PLANNED_ENTRY_ID == E)`;
 *    if original B disappears and B' builds on M (`Q2' != Q2`, `E2' != E2`), original B's decision immediately aborts
 *    and can never authorize B'.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIRECTIVE_FILE_RE = /^cases\/[A-Za-z0-9._-]+\.directive\.json$/u;
const ALLOWED_DIRECTIVES = new Set(['normal', 'hold_for_successor_then_pass', 'hold_for_successor_then_fail']);
export const ACTIONS_APP_ID = 15368;

export function makeGit(repoDir) {
  return (...args) =>
    execFileSync('git', ['--no-replace-objects', '-C', repoDir, ...args], {
      encoding: 'utf8',
    }).trim();
}

/** Read a single marker using the ZIP directory. Streamed entries may have size 0 in the local header. */
export function extractMarkerFromZip(zipBytes) {
  if (!Buffer.isBuffer(zipBytes) || !zipBytes.length || zipBytes.length > 512 * 1024) {
    throw new Error('Unexpected marker archive size');
  }
  // Python standard library only. No shell, file extraction or package installation.
  const reader = `
import io, sys, zipfile
limit = 64 * 1024
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:
    files = z.infolist()
    if len(files) != 1 or files[0].orig_filename != "p-marker.json":
        raise ValueError("Expected exactly one p-marker.json")
    info = files[0]
    if not (0 < info.file_size <= limit) or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
        raise ValueError("Unexpected marker format")
    with z.open(info) as f:
        data = f.read(limit+1)
    if len(data) != info.file_size:
        raise ValueError("Marker length mismatch")
    sys.stdout.buffer.write(data)
`;
  const programs = process.platform === 'win32' ? [['py', '-3'], ['python'], ['python3']] : [['python3']];
  for (const [bin, ...args] of programs) {
    const result = spawnSync(bin, [...args, '-I', '-c', reader], {
      input: zipBytes, timeout: 10000, maxBuffer: 128 * 1024, windowsHide: true,
    });
    if (result.error?.code === 'ENOENT') continue;
    if (result.error || result.status !== 0) throw new Error('Marker ZIP unreadable or unexpected');
    const marker = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.stdout));
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error('Expected a marker object');
    return marker;
  }
  throw new Error('Python 3 required to read marker ZIPs');
}

/**
 * Resolve directive strictly for THIS candidate Q against its validated sole parent Q^1 and registered PR head H.
 * Inherited directive files from Q1 in Q2 (or from earlier landed cases on main) are ignored completely.
 */
export function resolveCandidateDirective(git, candidateSha, parentSha, prHeadSha) {
  const changedInQ = git('diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', parentSha, candidateSha)
    .split('\n')
    .filter((p) => p.length > 0 && DIRECTIVE_FILE_RE.test(p));

  if (changedInQ.length === 0) {
    return { directive: 'normal', directiveFile: null };
  }
  if (changedInQ.length > 1) {
    throw new Error(`Ambiguous candidate directives in diff(${parentSha}, ${candidateSha}): ${changedInQ.join(', ')}`);
  }
  const file = changedInQ[0];
  const mergeBase = git('merge-base', parentSha, prHeadSha);
  const changedInPr = git('diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', mergeBase, prHeadSha)
    .split('\n')
    .filter((p) => p === file);
  if (changedInPr.length !== 1) {
    return { directive: 'normal', directiveFile: null };
  }
  const qBlob = git('rev-parse', `${candidateSha}:${file}`);
  const prBlob = git('rev-parse', `${prHeadSha}:${file}`);
  if (qBlob !== prBlob) {
    throw new Error(`Directive blob mismatch between candidate ${candidateSha} and PR head ${prHeadSha}`);
  }
  const parsed = JSON.parse(git('cat-file', 'blob', qBlob));
  const directive = parsed?.directive ?? 'normal';
  if (!ALLOWED_DIRECTIVES.has(directive) || parsed?.target_file !== file) {
    throw new Error(`Malformed directive payload in ${file}`);
  }
  return { directive, directiveFile: file };
}

// An entry may be visible before GitHub has built its candidate. Keep it in
// position, but never use missing data as evidence for a plan or approval.
function hasCandidateIdentity(entry) {
  return !!entry && typeof entry.id === 'string' && entry.id.trim().length > 0 &&
    [1, 2].includes(entry.position) &&
    Number.isSafeInteger(entry.prNumber) && entry.prNumber > 0 &&
    [entry.headSha, entry.baseSha, entry.prHeadSha].every(
      (sha) => typeof sha === 'string' && /^[0-9a-f]{40}$/u.test(sha),
    );
}

function matchesPlan(entry, marker) {
  return hasCandidateIdentity(entry) && entry.id === marker.entry_id &&
    entry.headSha === marker.candidate_sha && entry.prNumber === marker.pr_number &&
    entry.prHeadSha === marker.pr_head_sha;
}

/** Execute Phase 1 (`plan` / positive position capture) for candidate Q. */
export async function runPlanPhase({ git, api, env, nowIso = () => new Date().toISOString() }) {
  const candidateSha = env.GITHUB_SHA;
  const workflowSha = env.GITHUB_WORKFLOW_SHA;
  const workflowRef = env.GITHUB_WORKFLOW_REF;
  const runId = String(env.GITHUB_RUN_ID);
  const attempt = Number(env.GITHUB_RUN_ATTEMPT);

  const mainTip = git('rev-parse', 'refs/remotes/origin/main^{commit}');
  const parents = git('rev-list', '--parents', '-n', '1', candidateSha).split(/\s+/u).filter(Boolean);
  if (parents.length !== 2 || parents[0] !== candidateSha) {
    throw new Error(`Expected 1-parent squash candidate for ${candidateSha}, got: ${parents.join(' ')}`);
  }
  const parentSha = parents[1];
  const treeSha = git('rev-parse', `${candidateSha}^{tree}`);

  const ownRun = await api.getOwnRun(runId);
  const queue = await api.getQueueSnapshot();
  const entry = queue.entries.find((e) => e.headSha === candidateSha);
  if (!entry) {
    throw new Error(`Candidate ${candidateSha} has no active mergeQueue entry`);
  }
  if (!hasCandidateIdentity(entry)) throw new Error('Incomplete candidate identity in queue plan');
  const pred = entry.position === 2 ? queue.entries.find((e) => e.position === 1) ?? null : null;
  if (entry.position === 2 && (!hasCandidateIdentity(pred) || pred.id === entry.id || pred.headSha !== parentSha)) {
    throw new Error(`Position-2 entry ${entry.id} parent ${parentSha} does not match position-1 entry ${pred?.headSha ?? 'none'}`);
  }

  await api.ensureCommitFetched(entry.prHeadSha);
  const { directive, directiveFile } = resolveCandidateDirective(git, candidateSha, parentSha, entry.prHeadSha);

  // Minimal sanitized cross-job marker bound to (candidate, entry, position, predecessor, run_id, attempt)
  const marker = {
    schema: 'stage0b-p-marker-v1',
    captured_at_utc: nowIso(),
    candidate_sha: candidateSha,
    sole_parent: parentSha,
    tree_sha: treeSha,
    main_tip_at_capture: mainTip,
    entry_id: entry.id,
    position: entry.position,
    entry_base_sha: entry.baseSha,
    pr_number: entry.prNumber,
    pr_head_sha: entry.prHeadSha,
    predecessor_entry_id: pred ? pred.id : null,
    predecessor_sha: pred ? pred.headSha : null,
    workflow_id: ownRun.workflowId,
    workflow_url: ownRun.workflowUrl,
    workflow_sha: workflowSha,
    workflow_ref: workflowRef,
    run_id: runId,
    attempt,
    directive,
    directive_file: directiveFile,
  };
  return marker;
}

/**
 * Evaluate ONE poll tick of Predecessor A's barrier (`hold_for_successor_then_pass` | `hold_for_successor_then_fail`).
 * Returns `{ ready: false, reason }` until positive run-bound position-2 marker + green B CI + pending B gate exist!
 */
export async function checkSuccessorBarrierOnce({ git, api, ownMarker }) {
  const q1 = ownMarker.candidate_sha;
  const e1 = ownMarker.entry_id;
  const queue = await api.getQueueSnapshot();
  const pos1 = queue.entries.find((e) => e.position === 1);
  const pos2 = queue.entries.find((e) => e.position === 2);
  if (!matchesPlan(pos1, ownMarker)) {
    return { ready: false, reason: 'own_pos1_entry_missing_or_changed' };
  }
  if (!pos2 || pos2.headSha === q1) {
    return { ready: false, reason: 'no_pos2_entry_yet' };
  }
  if (!hasCandidateIdentity(pos2) || pos2.id === e1) {
    return { ready: false, reason: 'pos2_candidate_not_ready' };
  }
  const q2 = pos2.headSha;
  const e2 = pos2.id;

  const checks = await api.getCheckRuns(q2);
  const bCi = checks.find(
    (c) => c.name === 'ci-gate' && c.appId === ACTIONS_APP_ID && c.status === 'completed' && c.conclusion === 'success',
  );
  if (!bCi) return { ready: false, reason: 'b_ci_gate_not_succeeded_yet' };

  const bGatePending = checks.find(
    (c) => c.name === 'queue-gate' && c.appId === ACTIONS_APP_ID && c.status === 'in_progress',
  );
  if (!bGatePending) return { ready: false, reason: 'b_required_gate_not_in_progress' };

  // Require positive run-bound capture marker from B's active required-workflow run and attempt!
  const bMarker = await api.getCapturedMarkerForRun(bGatePending.runId, bGatePending.attempt, q2);
  if (!bMarker) {
    return { ready: false, reason: 'b_position_capture_marker_not_recorded_yet' };
  }
  if (
    bMarker.schema !== 'stage0b-p-marker-v1' ||
    !matchesPlan(pos2, bMarker) ||
    bMarker.sole_parent !== q1 ||
    bMarker.position !== 2 ||
    bMarker.predecessor_entry_id !== e1 ||
    bMarker.predecessor_sha !== q1 ||
    String(bMarker.run_id) !== String(bGatePending.runId) ||
    Number(bMarker.attempt) !== Number(bGatePending.attempt)
  ) {
    return { ready: false, reason: 'b_position_capture_marker_mismatch' };
  }

  await api.ensureCommitFetched(q2);
  const q2Parents = git('rev-list', '--parents', '-n', '1', q2).split(/\s+/u).filter(Boolean);
  if (q2Parents.length !== 2 || q2Parents[1] !== q1) {
    return { ready: false, reason: 'q2_git_parent_not_q1' };
  }

  return {
    ready: true,
    observedB: {
      q2,
      e2,
      q2_parents: q2Parents,
      b_ci_check_id: bCi.id,
      b_ci_run_id: bCi.runId,
      b_ci_attempt: bCi.attempt,
      b_qg_check_id: bGatePending.id,
      b_qg_run_id: bGatePending.runId,
      b_qg_attempt: bGatePending.attempt,
      b_marker: bMarker,
    },
  };
}

/**
 * Evaluate ONE poll tick of final publication readiness for candidate Q (Depth-1 or promoted Depth-2).
 * Returns `{ status: 'wait' | 'abort' | 'approve', reason, evidence }`.
 */
export async function checkFinalApprovalOnce({ api, ownMarker }) {
  const q = ownMarker.candidate_sha;
  const plannedEntryId = ownMarker.entry_id;
  const parentSha = ownMarker.sole_parent;
  const initialPos = ownMarker.position;
  const initialMain = ownMarker.main_tip_at_capture;

  const queue = await api.getQueueSnapshot();
  const liveMain = queue.mainOid;
  const liveEntry = queue.entries.find((e) => e.id === plannedEntryId && e.headSha === q);
  if (!liveEntry) {
    return {
      status: 'abort',
      reason: 'original_entry_or_candidate_removed_from_queue',
      evidence: { liveMain, queueEntries: queue.entries },
    };
  }
  if (!matchesPlan(liveEntry, ownMarker)) {
    return { status: 'abort', reason: 'incomplete_or_changed_entry_identity', evidence: { liveMain, liveEntry } };
  }
  if (initialPos === 2 && parentSha === initialMain) {
    return {
      status: 'abort',
      reason: 'pos2_parent_equaled_initial_main',
      evidence: { liveMain, parentSha, initialMain },
    };
  }
  // If main moved past initialMain to something that is NOT our sole parent (and cannot become our sole parent), abort!
  if (liveMain !== initialMain && liveMain !== parentSha) {
    return {
      status: 'abort',
      reason: 'main_diverged_from_expected_parent',
      evidence: { liveMain, parentSha, initialMain },
    };
  }
  if (liveMain !== parentSha || liveEntry.position !== 1) {
    return { status: 'wait', reason: 'awaiting_promotion_and_parent_landing' };
  }

  const ownChecks = await api.getCheckRuns(q);
  const ownCi = ownChecks.find(
    (c) => c.name === 'ci-gate' && c.appId === ACTIONS_APP_ID && c.status === 'completed' && c.conclusion === 'success',
  );
  if (!ownCi) {
    return { status: 'wait', reason: 'awaiting_own_ci_gate_success' };
  }

  if (initialPos === 1 && parentSha === initialMain) {
    return {
      status: 'approve',
      reason: 'depth1_ready',
      evidence: { mode: 'depth1', liveMain, liveEntry, ownCi },
    };
  }

  // Promoted candidate (or mid-startup promoted candidate): require green push audit on exact landed parentSha!
  const audits = await api.getPushAudits(parentSha);
  const greenAudit = audits.find(
    (a) => a.name === 'Main audit' && a.headSha === parentSha && a.status === 'completed' && a.conclusion === 'success',
  );
  if (!greenAudit) {
    return { status: 'wait', reason: 'awaiting_predecessor_push_audit_green' };
  }

  return {
    status: 'approve',
    reason: 'promoted_depth2_ready',
    evidence: { mode: 'promoted_depth2', liveMain, liveEntry, ownCi, parentAudit: greenAudit },
  };
}

// Reject malformed or misbound plan outputs before using the marker in either gate.
function validPlanMarker(m, env) {
  const text = (v) => typeof v === 'string' && v.trim().length > 0;
  const positive = (v) => Number.isSafeInteger(v) && v > 0;
  const oid = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/u.test(v);
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.schema !== 'stage0b-p-marker-v1') return false;
  if (
    !text(m.captured_at_utc) || !Number.isFinite(Date.parse(m.captured_at_utc)) ||
    !text(m.entry_id) || !positive(m.pr_number) ||
    ![m.candidate_sha, m.sole_parent, m.tree_sha, m.main_tip_at_capture, m.entry_base_sha,
      m.pr_head_sha, m.workflow_sha].every(oid) ||
    m.candidate_sha !== env.GITHUB_SHA || m.candidate_sha === m.sole_parent ||
    !positive(m.workflow_id) || !text(m.workflow_url) || m.workflow_sha !== env.GITHUB_WORKFLOW_SHA ||
    !text(m.workflow_ref) || m.workflow_ref !== env.GITHUB_WORKFLOW_REF ||
    !text(m.run_id) || !/^[1-9][0-9]*$/u.test(m.run_id) || m.run_id !== env.GITHUB_RUN_ID ||
    !positive(m.attempt) || String(m.attempt) !== env.GITHUB_RUN_ATTEMPT ||
    !ALLOWED_DIRECTIVES.has(m.directive) ||
    (m.directive_file === null ? m.directive !== 'normal' :
      !text(m.directive_file) || !DIRECTIVE_FILE_RE.test(m.directive_file))
  ) return false;

  if (m.position === 1) return m.predecessor_entry_id === null && m.predecessor_sha === null;
  return m.position === 2 && text(m.predecessor_entry_id) && m.predecessor_entry_id !== m.entry_id &&
    m.predecessor_sha === m.sole_parent && m.sole_parent !== m.main_tip_at_capture;
}

// CLI entrypoint when invoked inside GitHub Actions workflow (`node scripts/probe/queue-gate.mjs plan|gate`)
async function cliMain() {
  const phase = process.argv[2];
  if (!phase) return;
  const repoDir = process.cwd();
  const git = makeGit(repoDir);
  const repo = process.env.GITHUB_REPOSITORY;
  const [owner, name] = repo.split('/');
  const ghJson = (...args) =>
    JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));

  const api = {
    async getOwnRun(runId) {
      const r = ghJson(`/repos/${repo}/actions/runs/${runId}`);
      return { workflowId: r.workflow_id, workflowUrl: r.workflow_url };
    },
    async getQueueSnapshot() {
      const q = ghJson(
        'graphql',
        '-f',
        'query=query($o:String!,$n:String!){repository(owner:$o,name:$n){defaultBranchRef{target{oid}} mergeQueue(branch:"main"){entries(first:10){nodes{id position state baseCommit{oid} headCommit{oid} pullRequest{number headRefOid}}}}}}',
        '-f',
        `o=${owner}`,
        '-f',
        `n=${name}`,
      );
      const repoNode = q.data.repository;
      const nodes = repoNode.mergeQueue?.entries?.nodes;
      if (!Array.isArray(nodes) || nodes.some((n) => !n?.id || !Number.isSafeInteger(n.position))) {
        throw new Error('Queue snapshot missing entry list, ID or position');
      }
      return {
        mainOid: repoNode.defaultBranchRef.target.oid,
        entries: nodes.map((n) => ({
          id: n.id,
          position: n.position,
          state: n.state,
          baseSha: n.baseCommit?.oid ?? null,
          headSha: n.headCommit?.oid ?? null,
          prNumber: n.pullRequest?.number ?? null,
          prHeadSha: n.pullRequest?.headRefOid ?? null,
        })),
      };
    },
    async ensureCommitFetched(sha) {
      git('fetch', '--no-tags', '--quiet', 'origin', sha);
    },
    async getCheckRuns(sha) {
      const res = ghJson(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
      return (res.check_runs ?? []).map((c) => {
        const m = /\/actions\/runs\/([0-9]+)(?:\/attempts\/([0-9]+))?/u.exec(c.details_url ?? '');
        return {
          id: c.id,
          name: c.name,
          appId: c.app?.id ?? null,
          status: c.status,
          conclusion: c.conclusion,
          runId: m ? m[1] : null,
          attempt: m && m[2] ? Number(m[2]) : 1,
        };
      });
    },
    async getCapturedMarkerForRun(runId, attempt) {
      if (!runId) return null;
      const expectedName = `stage0b-p-marker-${runId}-${attempt}`;
      const arts = ghJson(`/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`);
      const found = (arts.artifacts ?? []).find((a) => a.name === expectedName && !a.expired);
      if (!found) return null;
      const zipBuf = execFileSync('gh', ['api', `/repos/${repo}/actions/artifacts/${found.id}/zip`], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return extractMarkerFromZip(zipBuf);
    },
    async getPushAudits(sha) {
      const res = ghJson(`/repos/${repo}/actions/runs?event=push&head_sha=${sha}&per_page=20`);
      return (res.workflow_runs ?? []).map((r) => ({
        id: r.id,
        name: r.name,
        headSha: r.head_sha,
        status: r.status,
        conclusion: r.conclusion,
      }));
    },
  };

  const tempDir = process.env.RUNNER_TEMP || '/tmp';
  if (phase === 'plan') {
    const marker = await runPlanPhase({ git, api, env: process.env });
    const outDir = join(tempDir, 'qg-plan');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'p-marker.json'), JSON.stringify(marker, null, 2) + '\n');
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `planned=true\nmarker_json=${JSON.stringify(marker)}\n`);
    }
    return;
  }

  if (phase === 'gate') {
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') return;
    if (process.env.PLANNED !== 'true') process.exit(1);
    const outDir = join(tempDir, 'qg-gate');
    mkdirSync(outDir, { recursive: true });
    let ownMarker;
    try {
      ownMarker = JSON.parse(process.env.MARKER_JSON);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!validPlanMarker(ownMarker, process.env)) {
      writeFileSync(join(outDir, 'aborted.json'), JSON.stringify({
        aborted_utc: new Date().toISOString(), status: 'abort', reason: 'invalid_plan_marker',
      }, null, 2));
      process.exit(1);
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    if (ownMarker.directive === 'hold_for_successor_then_pass' || ownMarker.directive === 'hold_for_successor_then_fail') {
      const deadline = Date.now() + 420_000;
      let barrier = null;
      while (Date.now() < deadline) {
        const res = await checkSuccessorBarrierOnce({ git, api, ownMarker });
        if (res.ready) {
          barrier = res;
          break;
        }
        await sleep(5000);
      }
      if (!barrier) {
        writeFileSync(join(outDir, 'barrier-timeout.json'), JSON.stringify({ timeout_utc: new Date().toISOString(), ownMarker }, null, 2));
        process.exit(1);
      }
      writeFileSync(join(outDir, 'a-barrier.json'), JSON.stringify({ satisfied_utc: new Date().toISOString(), ...barrier }, null, 2));
      if (ownMarker.directive === 'hold_for_successor_then_fail') {
        process.exit(1);
      }
    }

    const deadline = Date.now() + 900_000;
    while (Date.now() < deadline) {
      const res = await checkFinalApprovalOnce({ api, ownMarker });
      if (res.status === 'abort') {
        writeFileSync(join(outDir, 'aborted.json'), JSON.stringify({ aborted_utc: new Date().toISOString(), ...res }, null, 2));
        process.exit(1);
      }
      if (res.status === 'approve') {
        writeFileSync(join(outDir, 'approved.json'), JSON.stringify({ approved_utc: new Date().toISOString(), ...res }, null, 2));
        return;
      }
      await sleep(5000);
    }
    writeFileSync(join(outDir, 'approval-timeout.json'), JSON.stringify({ timeout_utc: new Date().toISOString(), ownMarker }, null, 2));
    process.exit(1);
  }
}

if (import.meta.main) {
  await cliMain();
}
