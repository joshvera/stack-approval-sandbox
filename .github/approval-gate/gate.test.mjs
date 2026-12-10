// Tests for approval-gate: node --test .github/approval-gate/
// Git scenarios build throwaway repos; run() is driven end to end against a fake GitHub
// backed by a real bare repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareResults, decide, run } from './gate.mjs';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
};
const sh = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

const APP = [
  'def a',
  ...Array.from({ length: 30 }, (_, i) => `  line ${i + 1}`),
  'end',
  'def b',
  '  check_auth',
  '  work',
  'end',
  'def c',
  '  check_auth',
  '  work',
  'end',
  '',
].join('\n');

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'));
  sh(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'app.rb'), APP);
  writeFileSync(join(dir, 'other.rb'), 'x\ny\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'base');
  const edit = (from, to, file = 'app.rb') => {
    const s = readFileSync(join(dir, file), 'utf8');
    assert.ok(s.includes(from), `missing: ${from}`);
    writeFileSync(join(dir, file), s.replace(from, to));
  };
  const commit = (msg) => {
    sh(dir, 'commit', '-qam', msg);
    return sh(dir, 'rev-parse', 'HEAD');
  };
  return { dir, edit, commit, git: (...a) => sh(dir, ...a) };
}

// ---------- merge-result comparison ----------

test('a rebase onto a main that changed another file keeps the approval', () => {
  const r = repo();
  r.git('checkout', '-qb', 'pr');
  r.edit('def b\n  check_auth', 'def b\n  check_auth\n  audit');
  const approved = r.commit('pr');
  r.git('checkout', '-q', 'main');
  r.edit('x\n', 'x0\n', 'other.rb');
  r.commit('main');
  r.git('checkout', '-q', 'pr');
  r.git('rebase', '-q', 'main');
  assert.equal(compareResults(r.dir, 'main', approved, 'HEAD'), 'same');
});

test('main adding lines above the change in the same file keeps the approval', () => {
  const r = repo();
  r.git('checkout', '-qb', 'pr');
  r.edit('def b\n  check_auth', 'def b\n  check_auth\n  audit');
  const approved = r.commit('pr');
  r.git('checkout', '-q', 'main');
  r.edit('  line 3\n', '  line 3\n  line 3a\n  line 3b\n');
  r.commit('main');
  r.git('checkout', '-q', 'pr');
  r.git('rebase', '-q', 'main');
  assert.equal(compareResults(r.dir, 'main', approved, 'HEAD'), 'same');
});

test('the same change moved to a spot with identical context is caught', () => {
  const r = repo();
  const block = (k) =>
    `def h${k}\n  pad\n  pad\n  pad\n  pad\n  check_auth\n  pad\n  pad\n  pad\n  pad\nend\n`;
  writeFileSync(join(r.dir, 'guard.rb'), block(1) + block(2));
  r.git('add', '-A');
  const base = r.commit('guard');
  r.git('checkout', '-qb', 'pr');
  writeFileSync(join(r.dir, 'guard.rb'), block(1).replace('  check_auth\n', '') + block(2));
  const approved = r.commit('drop auth in h1');
  r.git('reset', '-q', '--hard', base);
  writeFileSync(join(r.dir, 'guard.rb'), block(1) + block(2).replace('  check_auth\n', ''));
  r.commit('drop auth in h2 instead');
  assert.equal(compareResults(r.dir, 'main', approved, 'HEAD'), 'differs');
});

test('a real change pushed after approval is caught', () => {
  const r = repo();
  r.git('checkout', '-qb', 'pr');
  r.edit('  line 7\n', '  line seven\n');
  const approved = r.commit('pr');
  r.edit('  line seven\n', '  line 7!\n');
  r.commit('sneaky');
  assert.equal(compareResults(r.dir, 'main', approved, 'HEAD'), 'differs');
});

test('a conflict resolved by the pusher is caught', () => {
  const r = repo();
  r.git('checkout', '-qb', 'pr');
  r.edit('  line 10\n', '  line ten\n');
  const approved = r.commit('pr');
  r.git('checkout', '-q', 'main');
  r.edit('  line 10\n', '  line 10!\n');
  r.commit('main');
  r.git('checkout', '-qb', 'resolved');
  r.edit('  line 10!\n', '  line ten\n');
  r.commit('resolve by hand');
  // head now descends from main and carries a resolution nobody reviewed
  assert.equal(compareResults(r.dir, 'main', approved, 'HEAD'), 'differs');
});

test('a head that conflicts with its base is left alone', () => {
  const r = repo();
  r.git('checkout', '-qb', 'pr');
  r.edit('  line 10\n', '  line ten\n');
  const approved = r.commit('pr');
  r.edit('  line 11\n', '  line eleven\n');
  r.commit('more');
  r.git('checkout', '-q', 'main');
  r.edit('  line 10\n', '  line 10!\n');
  r.commit('main');
  assert.equal(compareResults(r.dir, 'main', approved, 'pr'), 'conflict');
});

test('an upper stacked PR rebased after the lower one merged keeps its approval', () => {
  const r = repo();
  r.git('checkout', '-qb', 's1');
  r.edit('  line 1\n', '  line 1\n  s1\n');
  const a1 = r.commit('s1');
  r.git('checkout', '-qb', 's2');
  r.edit('def b\n', 'def b\n  s2\n');
  const a2 = r.commit('s2');
  assert.equal(compareResults(r.dir, 's1', a2, 's2'), 'same');
  r.git('checkout', '-q', 'main');
  r.edit('  line 20\n', '  line 20 on main\n');
  r.commit('main');
  r.git('merge', '-q', '--no-ff', 's1', '-m', 'merge s1');
  r.git('checkout', '-q', 's2');
  r.git('rebase', '-q', '--onto', 'main', a1, 's2');
  assert.equal(compareResults(r.dir, 'main', a2, 's2'), 'same');
});

// ---------- decide ----------

const H = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const user = (login) => ({ login, type: 'User' });
const approval = (id, login, at = '2026-12-10T10:00:00Z', commit = H) => ({
  id,
  state: 'APPROVED',
  user: user(login),
  submitted_at: at,
  commit_id: commit,
});
function peer(number, extra = {}) {
  return {
    pr: { number, user: user('author'), base: { ref: 'main' } },
    reviews: [],
    commits: [{ sha: H, author: user('author'), committer: user('author') }],
    records: new Map(),
    permissionOf: () => 'write',
    own: { base: 'c'.repeat(40), patch: 'p' },
    base: { lastEventAt: null, lastManualAt: null },
    stacked: false,
    matches: new Map(),
    pushes: [{ at: '2026-12-10T09:00:00Z', login: 'author', bot: false, after: H }],
    ...extra,
  };
}
const rec = (reviewId, sha) => ({
  reviewId: String(reviewId),
  sha,
  base: 'c'.repeat(40),
  patch: 'p',
});

test('an approval of the head passes and is recorded', () => {
  const r = decide({ head: H, prs: [peer(1, { reviews: [approval(5, 'kento')] })] });
  assert.equal(r.conclusion, 'success');
  assert.deepEqual(
    r.newRecords.map((x) => x.rec.sha),
    [H],
  );
});

test('an approval of an older commit that merges to the same code still counts', () => {
  const p = peer(1, {
    reviews: [approval(5, 'kento', undefined, OLD)],
    records: new Map([['5', rec(5, OLD)]]),
    matches: new Map([[OLD, 'same']]),
  });
  const r = decide({ head: H, prs: [p] });
  assert.equal(r.conclusion, 'success');
  assert.equal(r.dismissals.length, 0);
});

test('an approval whose code changed is dismissed', () => {
  const p = peer(1, {
    reviews: [approval(5, 'kento', undefined, OLD)],
    records: new Map([['5', rec(5, OLD)]]),
    matches: new Map([[OLD, 'differs']]),
  });
  const r = decide({ head: H, prs: [p] });
  assert.equal(r.conclusion, 'failure');
  assert.deepEqual(
    r.dismissals.map((d) => d.reason),
    ['code changed'],
  );
});

test('a conflict, or an approved commit that is gone, fails without dismissing', () => {
  for (const m of ['conflict', 'missing', 'ambiguous']) {
    const p = peer(1, {
      reviews: [approval(5, 'kento', undefined, OLD)],
      records: new Map([['5', rec(5, OLD)]]),
      matches: new Map([[OLD, m]]),
    });
    const r = decide({ head: H, prs: [p] });
    assert.equal(r.conclusion, 'failure', m);
    assert.equal(r.dismissals.length, 0, m);
  }
});

test('someone who pushed before approving cannot approve', () => {
  const p = peer(1, {
    reviews: [approval(5, 'alice')],
    pushes: [{ at: '2026-12-10T09:00:00Z', login: 'alice', bot: false, after: H }],
  });
  const r = decide({ head: H, prs: [p] });
  assert.equal(r.conclusion, 'failure');
  assert.deepEqual(
    r.dismissals.map((d) => d.reason),
    ['ineligible'],
  );
});

test('a bot push needs two approvals', () => {
  const pushes = [{ at: '2026-12-10T09:00:00Z', login: 'claude', bot: true, after: H }];
  const one = decide({ head: H, prs: [peer(1, { pushes, reviews: [approval(5, 'kento')] })] });
  assert.equal(one.conclusion, 'failure');
  const two = decide({
    head: H,
    prs: [peer(1, { pushes, reviews: [approval(5, 'kento'), approval(6, 'asta')] })],
  });
  assert.equal(two.conclusion, 'success');
});

test('a stacked PR passes only when the PR below passes', () => {
  const stacked = (below) =>
    peer(2, {
      pr: { number: 2, user: user('author'), base: { ref: 's1' } },
      stacked: true,
      reviews: [approval(5, 'kento')],
      below,
    });
  assert.equal(decide({ head: H, prs: [stacked({ ok: true, note: '' })] }).conclusion, 'success');
  const r = decide({
    head: H,
    prs: [stacked({ ok: false, note: '#1 below it is not approved.' })],
  });
  assert.equal(r.conclusion, 'failure');
  assert.match(r.summary, /#1 below it is not approved/);
  assert.equal(decide({ head: H, prs: [stacked(undefined)] }).conclusion, 'failure');
});

// ---------- run(), end to end against a fake GitHub ----------

function fakeGitHub(origin, prs, { reviews = {}, pushes = {} } = {}) {
  const posted = { checks: [], comments: [], dismissals: [] };
  let checkId = 0;
  const sha = (ref) => sh(origin, 'rev-parse', ref);
  const pull = (n) => {
    const p = prs[n];
    return {
      number: n,
      state: 'open',
      user: user('author'),
      head: { ref: p.head, sha: sha(p.head), repo: { full_name: 'o/r' } },
      base: { ref: p.base },
    };
  };
  const comments = {};
  const gh = {
    async call(method, path, body) {
      let m;
      if (method === 'GET' && (m = path.match(/^\/pulls\/(\d+)$/))) return pull(Number(m[1]));
      if (method === 'GET' && (m = path.match(/^\/collaborators\/([^/]+)\/permission$/)))
        return { permission: 'write' };
      if (method === 'GET' && (m = path.match(/^\/activity\?ref=([^&]+)/))) {
        const branch = decodeURIComponent(m[1]).replace('refs/heads/', '');
        return (pushes[branch] ?? []).concat([
          {
            activity_type: 'push',
            timestamp: '2026-12-10T09:00:00Z',
            actor: { login: 'author', type: 'User' },
            after: sha(branch),
          },
        ]);
      }
      if (method === 'POST' && path === '/check-runs') {
        posted.checks.push({ id: ++checkId, ...body });
        return { id: checkId };
      }
      if (method === 'PATCH' && (m = path.match(/^\/check-runs\/(\d+)$/))) {
        Object.assign(
          posted.checks.find((c) => c.id === Number(m[1])),
          body,
        );
        return {};
      }
      if (method === 'POST' && (m = path.match(/^\/issues\/(\d+)\/comments$/))) {
        const c = {
          user: { login: 'gate[bot]', type: 'Bot' },
          body: body.body,
          created_at: 't',
          updated_at: 't',
        };
        (comments[m[1]] ??= []).push(c);
        posted.comments.push(c);
        return c;
      }
      if (method === 'PUT' && path.includes('/dismissals')) {
        posted.dismissals.push(path);
        return {};
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    async all(path) {
      let m;
      if (path.startsWith('/pulls?state=open')) return Object.keys(prs).map((n) => pull(Number(n)));
      if ((m = path.match(/^\/pulls\/(\d+)\/reviews/))) return reviews[m[1]] ?? [];
      if ((m = path.match(/^\/pulls\/(\d+)\/commits/))) {
        const p = prs[m[1]];
        return sh(origin, 'rev-list', `${p.base}..${p.head}`)
          .split('\n')
          .filter(Boolean)
          .map((s) => ({ sha: s, author: user('author'), committer: user('author') }));
      }
      if ((m = path.match(/^\/issues\/(\d+)\/comments/))) return comments[m[1]] ?? [];
      throw new Error(`unexpected all ${path}`);
    },
    async graphql() {
      return {
        repository: {
          pullRequest: { timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] } },
        },
      };
    },
  };
  return { gh, posted };
}

function stackOrigin() {
  const r = repo();
  r.git('checkout', '-qb', 's1');
  r.edit('  line 1\n', '  line 1\n  s1\n');
  r.commit('s1');
  r.git('checkout', '-qb', 's2');
  r.edit('def b\n', 'def b\n  s2\n');
  r.commit('s2');
  r.git('checkout', '-qb', 's3');
  r.edit('def c\n', 'def c\n  s3\n');
  r.commit('s3');
  const origin = mkdtempSync(join(tmpdir(), 'gate-origin-'));
  sh(origin, 'clone', '-q', '--bare', r.dir, '.');
  const work = mkdtempSync(join(tmpdir(), 'gate-work-'));
  sh(work, 'init', '-q');
  sh(work, 'remote', 'add', 'origin', origin);
  return { r, origin, work };
}
const runEnv = (extra) => ({
  RECORD_KEY: 'k',
  REPO: 'o/r',
  DEFAULT_BRANCH: 'main',
  BOT_LOGIN: 'gate[bot]',
  RUN_URL: 'u',
  ...extra,
});
const STACK = {
  1: { head: 's1', base: 'main' },
  2: { head: 's2', base: 's1' },
  3: { head: 's3', base: 's2' },
};
const approvalAt = (id, origin, branch) => ({
  ...approval(id, 'kento'),
  commit_id: sh(origin, 'rev-parse', branch),
});

test('run: a fully approved stack passes at every level, so it can be merged from the top', async () => {
  const { origin, work } = stackOrigin();
  const reviews = {
    1: [approvalAt(11, origin, 's1')],
    2: [approvalAt(12, origin, 's2')],
    3: [approvalAt(13, origin, 's3')],
  };
  const { gh, posted } = fakeGitHub(origin, STACK, { reviews });
  await run(runEnv({ HEAD_BRANCH: 's1', SHA: sh(origin, 'rev-parse', 's1') }), { gh, cwd: work });
  // an event on the bottom branch re-checks the two PRs stacked on it
  assert.equal(posted.checks.length, 3);
  assert.deepEqual(
    posted.checks.map((c) => c.conclusion),
    ['success', 'success', 'success'],
  );
});

test('run: the top of a stack fails while a PR below it is unapproved', async () => {
  const { origin, work } = stackOrigin();
  const reviews = { 1: [approvalAt(11, origin, 's1')], 3: [approvalAt(13, origin, 's3')] };
  const { gh, posted } = fakeGitHub(origin, STACK, { reviews });
  await run(runEnv({ PR_NUMBER: '3' }), { gh, cwd: work });
  assert.equal(posted.checks.length, 1);
  assert.equal(posted.checks[0].conclusion, 'failure');
  assert.match(posted.checks[0].output.summary, /#2 below it doesn't pass yet/);
});

test('run: a sneaky push to a lower branch after approval fails the top too', async () => {
  const { r, origin, work } = stackOrigin();
  const reviews = {
    1: [approvalAt(11, origin, 's1')],
    2: [approvalAt(12, origin, 's2')],
    3: [approvalAt(13, origin, 's3')],
  };
  const { gh, posted } = fakeGitHub(origin, STACK, { reviews });
  // first run records the approvals
  await run(runEnv({ HEAD_BRANCH: 's1', SHA: sh(origin, 'rev-parse', 's1') }), { gh, cwd: work });
  // then s1 gets an unreviewed change and the stack is rebased on it
  r.git('checkout', '-q', 's1');
  r.edit('  line 25\n', '  line 25 sneaky\n');
  r.commit('sneaky');
  r.git('checkout', '-q', 's2');
  r.git('rebase', '-q', 's1');
  r.git('checkout', '-q', 's3');
  r.git('rebase', '-q', 's2');
  sh(r.dir, 'push', '-q', '-f', origin, 's1', 's2', 's3');
  posted.checks.length = 0;
  await run(runEnv({ HEAD_BRANCH: 's1', SHA: sh(origin, 'rev-parse', 's1') }), { gh, cwd: work });
  const byHead = Object.fromEntries(posted.checks.map((c) => [c.head_sha, c.conclusion]));
  assert.equal(byHead[sh(origin, 'rev-parse', 's1')], 'failure');
  assert.equal(byHead[sh(origin, 'rev-parse', 's2')], 'failure');
  assert.equal(byHead[sh(origin, 'rev-parse', 's3')], 'failure');
});
