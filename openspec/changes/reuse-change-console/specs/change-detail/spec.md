## ADDED Requirements

### Requirement: The timeline offers the console choice at the next phase

The change detail SHALL keep the eligible lifecycle action at its checkpoint. When the action needs a different worktree and a console already exists, the primary action SHALL continue that console and its action menu SHALL offer a fresh console. The checkpoint SHALL show a compact status during the handoff and a specific next action on failure or while waiting for an implementation merge. Each PR link and its actions SHALL stay within the checkpoint that owns the PR.

#### Scenario: Archive while implementation is under review

- **WHEN** the change is locally complete and its implementation PR is open
- **THEN** Implementing links to that PR and Archived explains that Archive becomes available after merge

#### Scenario: Archive after implementation merges

- **WHEN** the merged implementation is available locally and the change has an existing console
- **THEN** Archive offers to continue there, its menu offers a fresh console, and either choice starts Archive in its own worktree

#### Scenario: The handoff needs attention

- **WHEN** the next phase cannot start or the agent conversation cannot be resumed across worktrees
- **THEN** the timeline shows the relevant status or recovery action in that checkpoint and keeps the previous transcript reachable
