# Design

## Context

The terminal process starts in the worktree recorded with its session. Session storage, Ship, completion reports and cleanup use that path and branch. Reusing that record for a different branch would make a late report or an old Ship result ambiguous.

## Decisions

### A console groups phase executions

Keep existing phase session records, terminal IDs and worktree identity. Add a persistent association that lets the Console tab show a sequence of executions and select the current one. Continue appends an execution to the selected console. Open a fresh console starts another group for the same change. Existing session links still open their original transcript, and older records can be displayed without migrating or inferring conversation IDs.

The primary phase action continues the console. A menu item opens a fresh one. Both use the same phase starter and eligibility checks. When a phase stays in the same worktree, such as Validate on the implementation branch, the existing prompt path can stay in use. In-place projects retain their one-folder workflow. A server-only archive can report progress without starting an agent.

### Worktree and conversation transitions

Prepare and validate the destination, then serialize the handoff under the existing per-change lock. Wait for any Ship already in progress to settle. If the source agent is still running, obtain confirmation to end its execution and keep its worktree. Once the source ends, launch the destination and update the selected execution. Preserve both the previous transcript and the phase links for older executions. A failed launch leaves the previous record reachable and exposes retry with the same destination.

The destination uses a profile-scoped conversation identifier only when the profile guarantees resuming that exact conversation in a different worktree. Existing resume commands that select the latest conversation are insufficient. For profiles without verified cross-worktree resume, start a new agent conversation with the destination's phase prompt and keep prior output available to the user. The new agent reads the existing OpenSpec artifacts for context. The system neither parses terminal output nor injects transcript text into a prompt.

### PR ownership and recovery

The implementation merge gate still applies to Archive. Recheck merge evidence and the local base before preparing its worktree. Assign every Ship operation and completion report to its phase session, branch and action identity. Records for previous branches remain visible in their own timeline checkpoints. A legacy archive found on an implementation worktree retains its original files and gets an actionable explanation at Archive. Any subsequent delivery must use an archive worktree.

The existing Archive gate and PR ownership requirement in the active `isolate-archive-delivery` delta stays in force. This proposal supersedes its after-merge instruction to end the implementation session manually. Reconcile that scenario during implementation. Direct terminal prompt semantics and existing explicit proposal handoff rules continue to apply outside the new managed phase handoff.

## Risks and trade-offs

- Some agents cannot resume across worktrees. The transcript provides continuity for the user, and the phase prompt gives the new agent the current work context.
- A failed launch can happen after the current process ends. Keeping the previous execution and reusing the prepared destination makes recovery explicit and avoids spawning two agents.
- Legacy dirty worktrees can contain edits worth keeping. The handoff does not copy edits across branches automatically.
