# Tasks

## 1. Console and phase identity

- [x] 1.1 Store console membership and ordering for phase sessions. Keep existing session links and records readable.
- [x] 1.2 Prepare and validate the next worktree, then serialize phase handoff with start, resume and Ship. Preserve the prior worktree and make launch failure retryable.
- [x] 1.3 Define profile support for exact cross-worktree conversation resume. Use a fresh phase prompt with preserved transcript access when that support is unavailable.
- [x] 1.4 Keep completion evidence, Ship and PR updates bound to the phase session and branch. Reconcile the after-merge scenario in the `isolate-archive-delivery` change or its synced main spec.

## 2. Change detail

- [x] 2.1 Offer the phase action for the current console with a menu item to open a fresh console. Confirm before ending a running agent.
- [x] 2.2 Show the merge prerequisite, handoff status and retry at the relevant checkpoint. Keep the previous transcript reachable and show a recovery explanation for a legacy archive on the implementation branch.
- [x] 2.3 Update Help and the demo to describe and demonstrate both console choices.

## 3. Verification

- [x] 3.1 Cover Drafts to Implementing and Implementing to Archived, including fresh console and reused console choices, unsupported conversation resume and server-only Archive.
- [x] 3.2 Cover prior edits, concurrent actions, failure after stopping the agent, retry, stale merge evidence and late delivery from the previous phase.
- [x] 3.3 Run the repository checks and verify terminal handoff in the compiled binary.
- [x] 3.4 Add the independent What's new JSON entry.
