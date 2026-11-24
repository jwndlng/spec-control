# Proposal

## Why

Users should be able to work through a change from one console, or choose a fresh console for a phase. Today, a terminal is tied to the worktree where it started. The dashboard can ask a user to end an implementation session before Archive, and an older handoff can leave archive edits beside the implementation PR.

## What Changes

- Keep one change console available across Drafts, Implementing and Archived. Offer a fresh console from the phase action menu.
- Start each phase in its own managed worktree when it needs a separate PR. Keep the prior transcript reachable and resume the same agent conversation when the profile can safely identify and resume it in the destination worktree.
- Keep review, Ship and recovery actions attached to the phase and verified branch that own the PR. Explain the next step in the timeline when a phase is waiting on an implementation merge.
- Give an interrupted handoff a retry at the same checkpoint. Preserve the previous worktree and its edits.

## Non-goals

- Running multiple agents concurrently for one change.
- Migrating agent transcripts between providers or replaying terminal output into another agent.
- Changing when the implementation must merge before Archive or rewriting PR history.

## Capabilities

### Modified Capabilities

- `agent-sessions` — preserve console continuity across managed worktrees while keeping each execution bound to its own branch.
- `change-detail` — put the console choice, merge prerequisite and handoff recovery in the lifecycle checkpoint.

## Impact

- Change detail timeline, console selection, session routing and Help.
- Agent session startup, persistence, worktree handoff and delivery ownership checks.
- Session, change detail and lifecycle integration tests, demo behavior and What's new.
- Coordinate the successor scenario in the active `isolate-archive-delivery` delta if it is still active when this change is implemented.
