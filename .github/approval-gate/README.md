# approval-gate

A required check, posted by our own GitHub App, that passes when the code a PR would bring to
`main` is code an eligible reviewer approved. It replaces GitHub's "Require approval of the most
recent reviewable push", which drops approvals on pushes that change nothing, such as the rebase
GitHub does after the bottom PR of a stack merges.

## How it decides

- **What was approved.** When the gate first sees an approval of a PR's head, it records that
  commit in an HMAC-signed, append-only ledger comment on the PR. Edited comments are ignored.
- **Is it still what was approved?** Git merges the approved commit into the PR's base, and
  merges the current head into the same base. If the two trees match, the approval holds. So it
  survives rebases, retargets and `main` shifting lines around the change. A real change, a hunk
  moved to another spot, or a conflict the pusher resolved gives a different tree, and the
  approval is dismissed with a `git range-diff` to show what changed.
- **Who can approve.** Someone with write access who didn't author, commit or push to the PR
  before approving. Pushers come from GitHub's push log, not commit names, which the pushing
  machine sets. A PR that a bot pushed to (no person named in the push log) needs two approvals.
- **Stacks.** A stacked PR passes when its own code is approved and the PR below it passes, down
  to one that targets `main`. So an approved stack can be merged from the top in one step. A push
  to a lower branch re-checks every PR above it.

## Day to day

- Approve in the web UI after any rebase has finished.
- Merge a stack from the top, or bottom up. Either keeps approvals.
- Clicking "Update branch", or merging the PR below, counts as your push to that PR, so you
  can't then approve it. An approval you gave before still holds.
- Re-check a PR by hand: Actions → approval-gate → Run workflow, with the PR number.

## Setup

1. A GitHub App with Checks, Pull requests and Issues read and write, and Contents read, installed
   on this repository only.
2. An `approval-gate` environment whose deployment branches are limited to `main`, holding the
   secrets `APPROVAL_APP_KEY` (the App's private key) and `APPROVAL_RECORD_KEY` (random, 32 bytes
   hex). The repository variable `APPROVAL_APP_ID` holds the App's ID.
3. Optional: set the repository variable `APPROVAL_GATE_SHADOW=true` to post a neutral
   `approval-gate-shadow` check that dismisses nothing.
4. Cutover, in one ruleset change on `main`: require the `approval-gate` check from the App, turn
   off "Require approval of the most recent reviewable push" and "Dismiss stale approvals", and
   allow merge commits only. Then re-check open PRs once.

## Known limits

- Merge commits only. A squash merge of a lower stacked PR can let the PR above carry code the
  lower one removed.
- Forks aren't supported, and a branch with 100 or more entries in GitHub's push log needs a fresh
  PR (the gate reads one page).
- The approved commit is fetched by its SHA. GitHub keeps force-pushed commits fetchable for a
  while but doesn't promise how long; if it's gone, the gate asks for a new review and dismisses
  nothing.
- An approval of an older `main` still counts when the code merges cleanly. That's what `main`
  allows today, since it doesn't require PRs to be up to date.

## Tests

```shell
node --test .github/approval-gate/gate.test.mjs
```
