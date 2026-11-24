## ADDED Requirements

### Requirement: A change console continues across phase worktrees

When a managed action needs a different worktree, the dashboard SHALL offer to continue the change console or open a fresh console. Both choices SHALL run the phase in its own verified worktree. The previous transcript and worktree SHALL remain accessible under existing retention and cleanup rules.

#### Scenario: Continue from Drafts to Implementing

- **WHEN** the user continues from the proposal console into Implementing
- **THEN** the console remains selected, implementation starts on its own branch, and the proposal transcript remains accessible

#### Scenario: Start Archive in a fresh console

- **WHEN** implementation has merged and the user chooses a fresh console for Archive
- **THEN** Archive uses its own branch from a default-branch revision containing the implementation and the previous console remains accessible

### Requirement: Console continuation resumes only an identified conversation

The dashboard SHALL resume the previous agent conversation only when its profile can identify that exact conversation and resume it from the destination worktree. Otherwise the dashboard SHALL start a new conversation with the destination phase prompt and keep the previous transcript reachable.

#### Scenario: Exact conversation resume is unavailable

- **WHEN** the user continues the console and the profile cannot identify or safely resume the prior conversation in the destination
- **THEN** the dashboard starts a new conversation in the destination worktree and tells the user that the previous transcript is available

### Requirement: Phase handoff preserves prior work

The dashboard SHALL serialize handoff with start, resume and Ship for the same change. It SHALL verify eligibility, destination and required merge evidence before stopping an active agent. It SHALL obtain confirmation before interrupting that agent and keep at most one agent running per change. Handoff SHALL preserve the previous worktree, uncommitted files, branch and PR.

#### Scenario: Archive cannot advance before implementation merge

- **WHEN** the implementation PR is open or the dashboard cannot verify that the available archive base contains the merged implementation
- **THEN** the phase action explains the missing prerequisite and leaves the current agent and worktree available

#### Scenario: Destination launch fails and can be retried

- **WHEN** the source execution has ended and the destination launch fails
- **THEN** the console still shows the previous transcript and worktree, and retry resumes the same handoff without altering the source work

### Requirement: Delivery stays with its originating phase execution

Ship and completion evidence SHALL identify the originating phase session, action and worktree. The selected console SHALL leave delivery ownership intact.

#### Scenario: Late implementation delivery arrives during Archive

- **WHEN** implementation delivery reports a result after the user advances the console to Archive
- **THEN** that result updates only the implementation checkpoint and Archive can ship only from its own verified worktree
