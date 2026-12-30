# Reuse change console across phase worktrees

## Summary

- **Console continuity across managed worktrees**: Phase sessions now record `consoleId`, `consoleSequence`, and `continuedFromSessionId` while keeping existing session IDs, transcripts, URLs, and pre-existing records readable without migration (`src/shared/consoleGroups.ts`, `src/shared/types.ts`, `src/server/sessions/store.ts`).
- **Serialized phase handoff & retryable recovery**: `SessionManager.open` prepares and validates the destination worktree and Archive merge/local-base prerequisites before stopping any running source agent, serializes handoffs with start, resume, prompt, and Ship under the per-change lock, preserves the previous worktree/edits/branch/PR, persists failed handoffs in `handoffs.json`, and supports retrying the exact same handoff via `retryHandoffId` (`src/server/sessions/manager.ts`, `src/server/api.ts`).
- **Exact profile-scoped cross-worktree conversation resume**: Added optional `crossWorktreeResume` profile configuration (`src/server/config.ts`, `src/server/sessions/agents.ts`). Profiles without verified exact cross-worktree resume (including all built-in presets) start a new conversation with the destination phase prompt and record `conversationResume` so the UI tells the user the previous transcript remains available.
- **Delivery ownership & spec reconciliation**: Archive shipping is refused on non-archive branches (`feat/<change>`), late delivery updates remain scoped to their originating phase session and branch, and the after-merge scenario in `openspec/specs/change-detail/spec.md` (synced from `isolate-archive-delivery`) is reconciled to match the console handoff flow.
- **Change detail, Console, Help, Demo, and What's new**:
  - Timeline phase actions continue the existing console by default and offer opening a fresh console in the action menu, with `PhaseHandoffDialog` confirming before interrupting a running agent (`src/ui/sessions.tsx`, `src/ui/phaseHandoffDialog.tsx`, `src/ui/changeDetail.tsx`, `src/ui/lifecycleTimeline.tsx`).
  - Added checkpoint notices for open/stale implementation merge prerequisites, handoff status/retry, fresh-conversation transcript links, and legacy archive recovery explanations; grouped `ConsoleSessionList` by console in phase order (`src/ui/sessionPanel.tsx`, `src/ui/sessionState.ts`).
  - Updated Help (`src/ui/helpContent.tsx`), demo session seeding and handoff support (`src/ui/demo/demoSessions.ts`, `src/ui/demo/demoApi.ts`), and added `src/ui/changelog/entries/2026-12-30-reuse-change-console.json`.

## Checks run

- `bun run lint` — passed (0 errors; existing repo warnings only).
- `bun run typecheck` — passed (0 errors).
- `bun run build:demo` — passed (`dist/demo/index.html`).
- `bun test test/consoleHandoff.test.ts test/consoleHandoffUi.test.tsx test/whatsNew.test.ts test/lifecycleTimeline.test.ts test/sessionControls.test.tsx test/sessionState.test.ts test/sessionPanelUi.test.ts test/proposalSessions.test.ts test/sessionPrompt.test.ts test/demoSessions.test.ts test/helpContent.test.ts` — passed (158 pass, 0 fail).
- `bun test test/gitWrite.test.ts test/demoSynthetic.test.ts test/demoData.test.ts test/demoBundle.test.ts test/url.test.ts test/config.test.ts test/agents.test.ts test/artifactsApi.test.ts` — passed (170 pass, 0 fail).
- `bun test test/compiledCustomCommandSmoke.test.ts` — passed (builds `dist/spec-control` and verifies WebSocket terminal relay before and after Drafts-to-Implementing handoff plus replay of the prior Draft transcript).
- Full `bun run check` was run across all 204 test files (2516 pass, 1 fail: `test/artifactsApi.test.ts` detected a sibling worktree present in the local parent repository when run outside the sandbox; `bun test test/artifactsApi.test.ts` passed 10/10 in isolation).
