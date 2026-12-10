// approval-gate: passes only if the code a PR would bring to main was approved.
//
// Runs from main's copy (workflow_run / workflow_dispatch in approval-gate.yml).
// It never checks out or executes PR code; it only reads commits with `git diff`.
//
// For a PR at head X with base branch tip L: an eligible reviewer approved commit A, and git's
// merge of A into L gives exactly the tree that merging X into L gives. Approved commits are
// recorded in HMAC-signed ledger comments on the PR. So an approval carries over rebases,
// retargets and main moving, even when main shifts the lines around the PR's change; a change
// to the PR's own code, a moved hunk or a resolved conflict gives a different tree and gets
// the approval dismissed, with a range-diff.
//
// Stacked PRs (base is another branch): a stacked PR passes when its own code is approved and
// the open PR whose head is its base branch passes too, down to a PR that targets main. So a
// fully approved stack can be merged from the top in one step, and a push to a lower branch
// re-checks every PR above it.
//
// Who may approve comes from who pushed, not from commit names, which the pushing machine sets:
// anyone who pushed to the PR's branch before an approval can't give it. A push by a bot (such
// as a Claude cloud session, recorded as claude[bot]) doesn't say which person drove it, so a PR
// a bot pushed to needs two eligible approvals: one person's credentials can supply only one.
//
// To add an approval source later (for example a bot reviewer), add a function to SOURCES.

import { execFileSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MARKER = 'approval-gate:v3';
// A review page left open longer than this across a retarget is a known limit.
const RETARGET_WINDOW_MS = 24 * 3600 * 1000;
const MAX_COMMITS = 250; // the pulls/{n}/commits API returns at most 250
const WRITE_ROLES = new Set(['admin', 'write']);
const MAX_PUSHES = 100; // one page of the repository activity API
const MAX_STACK = 20; // PRs below a stacked PR the gate will follow
const PUSH_TYPES = new Set([
  'push',
  'force_push',
  'branch_creation',
  'pr_merge',
  'merge_queue_merge',
]);

// ---------- approval sources ----------
// (review, ctx) => null (not this source's kind of review) | { eligible, why }
// ctx: { pr, ineligible: Set<lowercase login> (author, committers, and pushers before this
//        review), permissionOf(login) }

export function humanReview(review, ctx) {
  if (review.user?.type !== 'User') return null;
  const login = review.user.login;
  if (ctx.ineligible.has(login.toLowerCase()))
    return { eligible: false, why: `${login} authored, committed or pushed to this PR` };
  if (!WRITE_ROLES.has(ctx.permissionOf(login)))
    return { eligible: false, why: `${login} has no write access` };
  return { eligible: true, why: login };
}

// Future: botReview(review, ctx) for an allowlisted App, under a written policy for which
// PRs it may approve.
export const SOURCES = [humanReview];

// ---------- pure helpers ----------

export function ineligibleLogins(pr, commits) {
  const out = new Set([pr.user.login.toLowerCase()]);
  for (const c of commits)
    for (const who of [c.author, c.committer])
      if (who?.login && who.login !== 'web-flow') out.add(who.login.toLowerCase());
  return out;
}

// Pushes to the PR's branch, newest first: { at, login, bot, after }. A push with no actor counts
// as a bot push: nobody can say who made it.
export function readPushes(activity) {
  return activity
    .filter((a) => PUSH_TYPES.has(a.activity_type))
    .map((a) => ({
      at: a.timestamp,
      login: a.actor?.login ?? null,
      bot: !a.actor?.login || a.actor.type !== 'User',
      after: a.after,
    }));
}

export const pushersBefore = (pushes, t) =>
  pushes.filter((x) => !x.bot && x.at <= t).map((x) => x.login.toLowerCase());
export const approvalsNeeded = (pushes) => (pushes.some((x) => x.bot) ? 2 : 1);

export const unattributed = (commits) =>
  commits.filter((c) => !c.author?.login || !c.committer?.login);

export function latestStances(reviews) {
  const decisive = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
  const latest = new Map();
  for (const r of reviews) {
    if (!decisive.has(r.state) || !r.user) continue;
    const key = r.user.login.toLowerCase();
    const prev = latest.get(key);
    if (
      !prev ||
      r.submitted_at > prev.submitted_at ||
      (r.submitted_at === prev.submitted_at && r.id > prev.id)
    )
      latest.set(key, r);
  }
  return [...latest.values()];
}

// ---------- records (append-only ledger comments on each PR, each line HMAC-signed) ----------

const sign = (key, repo, prNumber, r) =>
  createHmac('sha256', key)
    .update(`${MARKER}|${repo}|${prNumber}|${r.reviewId}|${r.sha}|${r.base}|${r.patch}`)
    .digest('hex');
export const recordLine = (key, repo, prNumber, r) =>
  `<!-- ${MARKER} review=${r.reviewId} sha=${r.sha} base=${r.base} patch=${r.patch} sig=${sign(key, repo, prNumber, r)} -->`;
export const LEDGER_HEADER =
  '**approval-gate** approval records (append-only). Edited lines are ignored.';
const LINE_RE = new RegExp(
  `<!-- ${MARKER} review=(\\d+) sha=([0-9a-f]{40}) base=([0-9a-f]{40}) patch=([0-9a-f]{64}|empty) sig=([0-9a-f]{64}) -->`,
  'g',
);

// The first valid record for a review wins: a review is recorded once, when first seen.
export function parseLedger(comments, { key, repo, prNumber, botLogin }) {
  const records = new Map();
  for (const c of comments) {
    if (
      c.user?.type !== 'Bot' ||
      c.user.login !== botLogin ||
      !(c.body ?? '').startsWith(LEDGER_HEADER)
    )
      continue;
    if (c.updated_at && c.updated_at !== c.created_at) continue; // edited by someone: ignore
    for (const m of c.body.matchAll(LINE_RE)) {
      const r = { reviewId: m[1], sha: m[2], base: m[3], patch: m[4] };
      if (
        timingSafeEqual(
          Buffer.from(m[5], 'hex'),
          Buffer.from(sign(key, repo, prNumber, r), 'hex'),
        ) &&
        !records.has(r.reviewId)
      )
        records.set(r.reviewId, r);
    }
  }
  return records;
}

// ---------- decision for one head ----------
//
// head: commit X. prs: every open PR whose head is X, each with:
//   pr, reviews, commits, records, permissionOf
//   own:  { base, patch } fingerprint of the PR's own diff (for a PR to main, the diff against
//         main), or null with ownError when it can't be computed
//   base: what happened to the PR's base, to judge whether an approval can be trusted:
//     lastEventAt   newest base change, force-push, deletion or reopen (any kind), or null
//     lastManualAt  newest manual retarget, base deletion, reopen, or base force-push that moved
//                   commits from the base into this PR, or null
//   stacked: the PR's base is not main
//   below: for a stacked PR, { ok, note }: whether the PR its base branch belongs to passes
//   matches: Map approved sha -> compareResults() outcome against the current head
//   pushes: pushes to the PR's branch (readPushes), or null with pushError when unreadable
// Returns { conclusion, title, summary, newRecords, dismissals }.
export function decide({ head, prs, sources = SOURCES }) {
  const notes = [],
    newRecords = [],
    dismissals = [];
  const approvers = new Map(); // PR number -> logins whose approval covers its current code

  if (prs.length === 0) notes.push('No open PR has this commit as its head.');
  for (const p of prs) {
    const n = p.pr.number;
    const say = (text) => notes.push(`#${n}: ${text}`);
    const dismiss = (review, reason, message) => {
      dismissals.push({
        prNumber: n,
        reviewId: String(review.id),
        reason,
        message: `approval-gate: ${message}`,
      });
      say(`dismissed ${review.user.login}'s approval: ${reason}.`);
    };

    // Cases where the gate can't judge this PR at all: fail, dismiss nothing.
    if (!p.own) {
      say(`${p.ownError} Nothing was dismissed.`);
      continue;
    }
    if (p.commits.length >= MAX_COMMITS) {
      say(`${MAX_COMMITS} or more commits can't be checked. Squash some.`);
      continue;
    }
    const unknown = unattributed(p.commits);
    if (unknown.length) {
      say(
        `commit ${unknown[0].sha.slice(0, 7)} has an author or committer email not linked to a GitHub account. Re-commit with a linked email; approvals will carry over.`,
      );
      continue;
    }
    if (!p.pushes) {
      say(`${p.pushError} Nothing was dismissed.`);
      continue;
    }
    const named = ineligibleLogins(p.pr, p.commits);
    approvers.set(n, []);

    for (const review of latestStances(p.reviews)) {
      if (review.state !== 'APPROVED') continue;
      const who = review.user.login;

      // 1. Find or make this approval's record. Eligibility and "what did the reviewer see"
      //    are settled once, here; afterwards the record only says which code was approved.
      let rec = p.records.get(String(review.id));
      if (!rec) {
        const ctx = {
          pr: p.pr,
          ineligible: new Set([...named, ...pushersBefore(p.pushes, review.submitted_at)]),
          permissionOf: p.permissionOf,
        };
        const verdict = sources.map((s) => s(review, ctx)).find(Boolean);
        if (!verdict) {
          say(`${who}'s approval isn't accepted by any approval source.`);
          continue;
        }
        if (!verdict.eligible) {
          dismiss(review, 'ineligible', `this approval can't count: ${verdict.why}.`);
          continue;
        }
        // Recording is only safe if the reviewer's diff can't have been smaller than the one
        // recorded: no base change since, and no retarget or base rewrite shortly before.
        const b = p.base;
        if (b.lastEventAt && b.lastEventAt >= review.submitted_at) {
          dismiss(
            review,
            'base changed after it',
            "the base branch changed after this approval, so the gate can't tell what was approved. Please review again.",
          );
          continue;
        }
        if (
          b.lastManualAt &&
          Date.parse(review.submitted_at) - Date.parse(b.lastManualAt) < RETARGET_WINDOW_MS
        ) {
          dismiss(
            review,
            'base retargeted or rewritten shortly before it',
            'this PR was retargeted, or its base rewritten, shortly before this approval, so the review may have shown a smaller diff. Please review again.',
          );
          continue;
        }
        if (review.commit_id !== head) {
          const what = review.commit_id
            ? `this approval of ${review.commit_id.slice(0, 7)}`
            : 'this approval (no commit recorded)';
          dismiss(
            review,
            'older commit',
            `${what} was never checked by the gate, so it can't be matched to the current code. Please review again.`,
          );
          continue;
        }
        rec = { reviewId: String(review.id), sha: head, base: p.own.base, patch: p.own.patch };
        newRecords.push({ prNumber: n, rec });
      }

      // 2. Compare the approved code with the PR's code now: merging the approved commit into
      //    the base must give the same tree as merging the head.
      const match = rec.sha === head ? 'same' : (p.matches?.get(rec.sha) ?? 'missing');
      if (match === 'conflict' || match === 'ambiguous') {
        say(
          match === 'conflict'
            ? `this PR conflicts with ${p.pr.base.ref}, so ${who}'s approval can't be checked. Nothing was dismissed.`
            : `${who} approved ${rec.sha.slice(0, 7)}, which has more than one merge base with ${p.pr.base.ref}, so it can't be compared. Please review again. Nothing was dismissed.`,
        );
        continue;
      }
      if (match === 'missing') {
        say(
          `${who} approved ${rec.sha.slice(0, 7)}, which can no longer be fetched, so it can't be compared. Please review again. Nothing was dismissed.`,
        );
        continue;
      }
      if (match !== 'same') {
        dismiss(
          review,
          'code changed',
          `merging this PR now gives different code than merging ${rec.sha.slice(0, 7)}, which was approved. See what changed: git range-diff ${rec.base.slice(0, 12)}..${rec.sha.slice(0, 12)} ${p.own.base.slice(0, 12)}..${head.slice(0, 12)}`,
        );
        continue;
      }

      // 3. The PR's code is approved. For a PR to main that's everything it brings.
      approvers.get(n).push(who);
    }
    const needed = approvalsNeeded(p.pushes),
      have = approvers.get(n).length;
    if (needed > 1 && have < needed)
      say(
        `a bot pushed to this PR, and a bot push doesn't say who drove it, so it needs ${needed} approvals of the current code. It has ${have}.`,
      );
  }
  // The check belongs to the commit, but each PR merges under its own approvals, so every open
  // PR with this head must be covered. A stacked PR merges everything below it too (GitHub
  // lands the PRs below when the top one merges), so the PR below must pass as well.
  const covered = (p) =>
    p.pushes && (approvers.get(p.pr.number)?.length ?? 0) >= approvalsNeeded(p.pushes);
  const uncovered = prs.filter((p) => !covered(p)).map((p) => `#${p.pr.number}`);
  if (uncovered.length) notes.push(`Not approved for the current code: ${uncovered.join(', ')}.`);
  const blockedBelow = prs.filter((p) => covered(p) && p.stacked && !p.below?.ok);
  for (const p of blockedBelow)
    notes.push(`#${p.pr.number}: ${p.below?.note ?? `the PR below it hasn't been checked.`}`);
  if (prs.length && !uncovered.length && !blockedBelow.length)
    return {
      conclusion: 'success',
      title: prs
        .map((p) => `Approved by ${approvers.get(p.pr.number).join(' and ')} on #${p.pr.number}`)
        .join('; '),
      summary: notes.join('\n\n') || 'Everything between main and this commit is approved.',
      newRecords,
      dismissals,
    };
  return {
    conclusion: 'failure',
    title: 'Needs approval of the current code',
    summary: notes.join('\n\n') || 'No eligible approval yet.',
    newRecords,
    dismissals,
  };
}

// ---------- git ----------

const gitIn = (cwd) => (args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 }).trim();
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function soleMergeBase(git, a, b) {
  const bases = git(['merge-base', '--all', a, b]).split('\n').filter(Boolean);
  if (bases.length !== 1)
    throw new Error(
      `${b.slice(0, 7)} has ${bases.length} merge bases with ${a}; rebase so there is one.`,
    );
  return bases[0];
}

// Fingerprint of base..head: sha256 of the diff text, with two parts that change without the
// change itself changing removed from text files: `index` lines (blob ids) and the function
// name git prints after a hunk's line numbers. Line numbers stay, so the same change in another
// place is a different change. Binary patches are deltas by offset, so they keep their index
// line. Attributes come from an empty tree and output flags are pinned, so neither a repo's
// .gitattributes nor git config can change the text; no external program runs.
export function fingerprint(cwd, base, head) {
  const mergeBase = soleMergeBase(gitIn(cwd), base, head);
  const diff = execFileSync(
    'git',
    [
      `--attr-source=${EMPTY_TREE}`,
      '-c',
      'core.quotePath=false',
      '-c',
      'diff.noprefix=false',
      '-c',
      'diff.mnemonicPrefix=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--full-index',
      '--binary',
      '--no-renames',
      '-U3',
      '--diff-algorithm=myers',
      '--indent-heuristic',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      mergeBase,
      head,
    ],
    { cwd, maxBuffer: 1 << 30 },
  );
  const text = diff
    .toString('latin1')
    .split(/\n(?=diff --git )/)
    .map((section) => {
      if (section.includes('\nGIT binary patch\n')) return section;
      return section
        .split('\n')
        .filter((l) => !l.startsWith('index '))
        .map((l) => l.replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/, '$1'))
        .join('\n');
    })
    .join('\n');
  return {
    base: mergeBase,
    patch: text ? createHash('sha256').update(text, 'latin1').digest('hex') : 'empty',
  };
}

export function isAncestor(cwd, a, b) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd });
    return true;
  } catch {
    return false;
  }
}

// The tree git produces by merging commit into base, or null if they conflict. Attributes come
// from an empty tree so a repo's .gitattributes can't pick a merge driver; no external program
// runs.
export function mergeResult(cwd, base, commit) {
  try {
    return execFileSync(
      'git',
      [`--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', '--no-messages', base, commit],
      { cwd, encoding: 'utf8', maxBuffer: 1 << 30 },
    )
      .split('\n')[0]
      .trim();
  } catch (e) {
    if (e.status === 1) return null; // conflicts
    throw e;
  }
}

// Does merging the approved commit into base give the same code as merging head into base?
// 'same' | 'differs' | 'conflict' (head conflicts with base: it can't merge, so don't judge).
// A conflict on the approved side that head resolves is a change a reviewer hasn't seen.
// More than one merge base on either side throws (soleMergeBase), as fingerprint() does.
export function compareResults(cwd, base, approved, head) {
  const git = gitIn(cwd);
  soleMergeBase(git, base, head);
  soleMergeBase(git, base, approved);
  const now = mergeResult(cwd, base, head);
  if (now === null) return 'conflict';
  return mergeResult(cwd, base, approved) === now ? 'same' : 'differs';
}

// ---------- GitHub API ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function api(token, repo) {
  const request = async (method, url, body) => {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, {
        method,
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
      });
      if (res.ok) return res.status === 204 ? null : res.json();
      const retry =
        res.status >= 500 ||
        res.status === 429 ||
        (res.status === 403 && res.headers.get('retry-after'));
      if (!retry || attempt === 4) {
        const e = new Error(
          `${method} ${url.replace('https://api.github.com', '')}: ${res.status} ${(await res.text()).slice(0, 300)}`,
        );
        e.status = res.status;
        throw e;
      }
      await sleep(Number(res.headers.get('retry-after') || 0) * 1000 || 2000 * attempt);
    }
  };
  const call = (method, path, body) =>
    request(method, `https://api.github.com/repos/${repo}${path}`, body);
  const all = async (path) => {
    const out = [];
    for (let page = 1; ; page++) {
      const batch = await call(
        'GET',
        `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
      );
      out.push(...batch);
      if (batch.length < 100) return out;
    }
  };
  const graphql = async (query, variables) => {
    const res = await request('POST', 'https://api.github.com/graphql', { query, variables });
    if (res.errors?.length) throw new Error(`graphql: ${JSON.stringify(res.errors).slice(0, 300)}`);
    return res.data;
  };
  return { call, all, graphql };
}

const BASE_EVENTS_QUERY = `
  query($owner: String!, $name: String!, $n: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $n) {
        timelineItems(
          last: 100
          itemTypes: [
            BASE_REF_CHANGED_EVENT
            BASE_REF_FORCE_PUSHED_EVENT
            BASE_REF_DELETED_EVENT
            AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT
            REOPENED_EVENT
          ]
        ) {
          pageInfo { hasPreviousPage }
          nodes {
            __typename
            ... on BaseRefChangedEvent { createdAt }
            ... on BaseRefDeletedEvent { createdAt }
            ... on ReopenedEvent { createdAt }
            ... on AutomaticBaseChangeSucceededEvent { createdAt }
            ... on BaseRefForcePushedEvent { createdAt beforeCommit { oid } }
          }
        }
      }
    }
  }`;

// ---------- orchestration ----------

export async function run(env, { gh, cwd }) {
  const { RECORD_KEY, REPO, SHA, HEAD_BRANCH, PR_NUMBER, DEFAULT_BRANCH, BOT_LOGIN, RUN_URL } = env;
  const shadow = env.SHADOW === 'true';
  const checkName = shadow ? 'approval-gate-shadow' : 'approval-gate';
  const [owner, name] = REPO.split('/');
  const git = gitIn(cwd);
  const fetchRef = (src, dst) => git(['fetch', '--quiet', '--no-tags', 'origin', `+${src}:${dst}`]);

  const permissions = new Map();
  const permissionOf = (login) => permissions.get(login.toLowerCase()) ?? 'none';
  const lookupPermission = async (login) => {
    if (permissions.has(login.toLowerCase())) return;
    try {
      permissions.set(
        login.toLowerCase(),
        (await gh.call('GET', `/collaborators/${encodeURIComponent(login)}/permission`)).permission,
      );
    } catch (e) {
      if (e.status === 404) permissions.set(login.toLowerCase(), 'none');
      else throw e;
    }
  };

  // Everything decide() needs about one PR at head X, or null if the PR no longer has head X.
  // Order matters: reviews, commits and comments; then the PR; then the base tip; then base
  // events. Any base change after we read something shows up in a later read.
  async function readPeer(number, head) {
    const [reviews, commits, comments] = await Promise.all([
      gh.all(`/pulls/${number}/reviews`),
      gh.all(`/pulls/${number}/commits`),
      gh.all(`/issues/${number}/comments`),
    ]);
    const p = await gh.call('GET', `/pulls/${number}`);
    if (p.state !== 'open' || p.head.sha !== head) return null;
    const baseRef = `refs/gate/base-${number}`;
    fetchRef(`refs/heads/${p.base.ref}`, baseRef);
    const onMain = p.base.ref === DEFAULT_BRANCH;
    const timeline = (await gh.graphql(BASE_EVENTS_QUERY, { owner, name, n: number })).repository
      .pullRequest.timelineItems;
    if (timeline.pageInfo?.hasPreviousPage)
      throw new Error(
        `#${number} has more than 100 base events; the gate can't read them all. Recreate the PR.`,
      );
    const events = timeline.nodes;

    // A PR to main: its own diff is the diff against main. Otherwise its own diff is L..X,
    // which only makes sense if the base tip L is an ancestor of X.
    let own = null,
      ownError = null;
    try {
      if (!onMain && !isAncestor(cwd, baseRef, head))
        ownError = `the base branch (${p.base.ref}) isn't an ancestor of this commit. For a stack, run \`gh stack rebase\`; the gate only judges PRs to main and stacks on them.`;
      else own = fingerprint(cwd, baseRef, head);
    } catch (e) {
      ownError = String(e.message);
    }

    // Events that could have shown the reviewer a smaller diff: manual retargets, base
    // deletions, reopens, and base force-pushes that moved commits from the base into this PR
    // (some commit now in L..X was reachable from the earlier tip; a missing tip counts).
    const manual = events.filter((e) =>
      ['BaseRefChangedEvent', 'BaseRefDeletedEvent', 'ReopenedEvent'].includes(e.__typename),
    );
    if (own)
      for (const e of events.filter((x) => x.__typename === 'BaseRefForcePushedEvent')) {
        try {
          fetchRef(e.beforeCommit.oid, 'refs/gate/before');
          if (
            git(['rev-list', '--count', head, `^${baseRef}`]) !==
            git(['rev-list', '--count', head, `^${baseRef}`, '^refs/gate/before'])
          )
            manual.push(e);
        } catch {
          manual.push(e);
        }
      }
    const newest = (list) =>
      list
        .map((e) => e.createdAt)
        .sort()
        .at(-1) ?? null;
    const base = { lastEventAt: newest(events), lastManualAt: newest(manual) };

    // Who pushed to the PR's branch, from GitHub's own push log. Commit names can't be trusted:
    // the pushing machine sets them. The log must already show this head, or a push made just
    // before an approval could be missing from it.
    let pushes = null,
      pushError = null;
    if (p.head.repo?.full_name !== REPO)
      pushError =
        "PRs from forks can't be checked: their pushes aren't in this repository's push log.";
    else {
      const log = await gh.call(
        'GET',
        `/activity?ref=${encodeURIComponent(`refs/heads/${p.head.ref}`)}&per_page=${MAX_PUSHES}`,
      );
      const all = readPushes(log);
      if (log.length >= MAX_PUSHES)
        pushError = `the branch has ${MAX_PUSHES} or more entries in GitHub's push log, and the gate reads one page. Open a new PR from a fresh branch.`;
      else if (all[0]?.after !== head)
        pushError = "GitHub's push log doesn't show this commit yet. Re-run the gate in a minute.";
      else pushes = all;
    }

    const records = parseLedger(comments, {
      key: RECORD_KEY,
      repo: REPO,
      prNumber: number,
      botLogin: BOT_LOGIN,
    });
    for (const r of latestStances(reviews))
      if (r.state === 'APPROVED' && !records.has(String(r.id)) && r.user.type === 'User')
        await lookupPermission(r.user.login);

    // For each recorded approval of an older commit: does merging it into the base now give the
    // same code as merging this head? The approved commit is fetched by id; GitHub keeps
    // force-pushed commits fetchable for a while, but doesn't promise how long.
    const matches = new Map();
    if (own)
      for (const r of records.values()) {
        if (r.sha === head || matches.has(r.sha)) continue;
        try {
          fetchRef(r.sha, `refs/gate/approved/${r.sha}`);
        } catch {
          matches.set(r.sha, 'missing');
          continue;
        }
        try {
          matches.set(r.sha, compareResults(cwd, baseRef, r.sha, head));
        } catch {
          matches.set(r.sha, 'ambiguous');
        }
      }

    return {
      pr: p,
      reviews,
      commits,
      records,
      permissionOf,
      own,
      ownError,
      base,
      stacked: !onMain,
      matches,
      pushes,
      pushError,
    };
  }

  // Judge one head: every open PR with that head, and for stacked PRs the PR below, down to
  // main. Memoized per run, so a stack is read once however many of its PRs are checked.
  let openCache = null;
  const openPRs = () => (openCache ??= gh.all('/pulls?state=open'));
  const judged = new Map();
  const evaluate = (head, path = [], seed = []) => {
    if (!judged.has(head)) judged.set(head, judge(head, [...path, head], seed));
    return judged.get(head);
  };
  async function judge(head, path, seed) {
    fetchRef(head, `refs/gate/heads/${head}`);
    // Every open PR whose head is this commit, from any branch: the check is per commit.
    const numbers = (await openPRs()).filter((p) => p.head.sha === head).map((p) => p.number);
    const inputs = [];
    for (const n of new Set([...seed, ...numbers])) {
      const peer = await readPeer(n, head);
      if (peer) inputs.push(peer);
    }
    for (const p of inputs) if (p.stacked && p.own) p.below = await belowOf(p, path);
    return { inputs, result: decide({ head, prs: inputs }) };
  }
  // Merging a stacked PR lands every PR below it, so it passes only if the PR below passes.
  async function belowOf(p, path) {
    if (path.length > MAX_STACK)
      return { ok: false, note: `the stack under it is more than ${MAX_STACK} PRs deep.` };
    const under = (await openPRs()).find(
      (q) => q.head.ref === p.pr.base.ref && q.head.repo?.full_name === REPO,
    );
    if (!under)
      return {
        ok: false,
        note: `its base branch ${p.pr.base.ref} isn't the head of an open PR, so what it brings to ${DEFAULT_BRANCH} can't be checked.`,
      };
    if (
      path.includes(under.head.sha) ||
      git(['rev-parse', `refs/gate/base-${p.pr.number}`]) !== under.head.sha
    )
      return {
        ok: false,
        note: `#${under.number} below it moved while this ran. Re-run the gate.`,
      };
    const { result } = await evaluate(under.head.sha, path, [under.number]);
    return result.conclusion === 'success'
      ? { ok: true, note: `#${under.number} below it passes.` }
      : { ok: false, note: `#${under.number} below it doesn't pass yet (${result.title}).` };
  }

  // Which PRs to check: the one dispatched, or the open PRs on the event's branch or with the
  // event's commit as head, plus every PR stacked on those (their result depends on the PRs
  // below). Each is judged as it is NOW.
  const start = PR_NUMBER
    ? [Number(PR_NUMBER)]
    : (await openPRs())
        .filter(
          (p) =>
            (HEAD_BRANCH && p.head.ref === HEAD_BRANCH && p.head.repo?.full_name === REPO) ||
            p.head.sha === SHA,
        )
        .map((p) => p.number);
  if (start.length) {
    const open = await openPRs();
    const branches = new Set(open.filter((p) => start.includes(p.number)).map((p) => p.head.ref));
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of open)
        if (
          branches.has(p.base.ref) &&
          !start.includes(p.number) &&
          p.head.repo?.full_name === REPO
        ) {
          start.push(p.number);
          branches.add(p.head.ref);
          grew = true;
        }
    }
  }
  if (start.length === 0 && SHA) {
    await gh.call('POST', '/check-runs', {
      name: checkName,
      head_sha: SHA,
      status: 'completed',
      conclusion: shadow ? 'neutral' : 'failure',
      details_url: RUN_URL,
      output: {
        title: 'No open PR for this commit',
        summary: 'approval-gate checks commits that are the head of an open PR.',
      },
    });
    return [];
  }

  const doneHeads = new Set(),
    results = [],
    errors = [];
  for (const number of new Set(start)) {
    const pr = await gh.call('GET', `/pulls/${number}`);
    const head = pr.head.sha;
    if (pr.state !== 'open' || doneHeads.has(head)) continue;
    doneHeads.add(head);
    const check = await gh.call('POST', '/check-runs', {
      name: checkName,
      head_sha: head,
      status: 'in_progress',
      details_url: RUN_URL,
    });
    try {
      const { inputs, result } = await evaluate(head, [], [pr.number]);
      for (const p of inputs) {
        // append-only, so concurrent runs can't lose a record
        const mine = result.newRecords.filter((r) => r.prNumber === p.pr.number);
        if (mine.length)
          await gh.call('POST', `/issues/${p.pr.number}/comments`, {
            body: `${LEDGER_HEADER}\n${mine.map(({ rec }) => recordLine(RECORD_KEY, REPO, p.pr.number, rec)).join('\n')}`,
          });
      }
      if (shadow) {
        const reasons = {};
        for (const d of result.dismissals) reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
        if (result.dismissals.length)
          result.summary += `\n\n(shadow) Would dismiss: ${Object.entries(reasons)
            .map(([r, k]) => `${k} × ${r}`)
            .join(', ')}.`;
      } else {
        for (const d of result.dismissals) {
          try {
            await gh.call('PUT', `/pulls/${d.prNumber}/reviews/${d.reviewId}/dismissals`, {
              message: d.message,
              event: 'DISMISS',
            });
          } catch (e) {
            // 422 is fine only if another run already dismissed it
            if (e.status !== 422) throw e;
            const r = await gh.call('GET', `/pulls/${d.prNumber}/reviews/${d.reviewId}`);
            if (r.state !== 'DISMISSED') throw e;
          }
        }
      }
      const pass = result.conclusion === 'success';
      await gh.call('PATCH', `/check-runs/${check.id}`, {
        status: 'completed',
        conclusion: shadow ? 'neutral' : result.conclusion,
        output: {
          title: (shadow ? `would ${pass ? 'pass' : 'fail'}: ${result.title}` : result.title).slice(
            0,
            255,
          ),
          summary: result.summary.slice(0, 60000),
        },
      });
      results.push({ head, ...result });
    } catch (err) {
      errors.push(err);
      await gh
        .call('PATCH', `/check-runs/${check.id}`, {
          status: 'completed',
          conclusion: shadow ? 'neutral' : 'failure',
          output: {
            title: 'approval-gate error',
            summary: `${String(err?.message ?? err).slice(0, 2000)}\n\nRe-run: Actions → approval-gate → Run workflow, with this PR's number.`,
          },
        })
        .catch(() => {});
    }
  }
  if (errors.length) throw errors[0];
  return results;
}

export async function main(env = process.env) {
  for (const k of ['GH_TOKEN', 'RECORD_KEY', 'REPO', 'DEFAULT_BRANCH', 'BOT_LOGIN'])
    if (!env[k]) throw new Error(`missing ${k}`);
  if (!env.SHA && !env.PR_NUMBER) throw new Error('missing SHA or PR_NUMBER');
  await run(env, { gh: api(env.GH_TOKEN, env.REPO), cwd: process.cwd() });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
