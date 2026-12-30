// UI, timeline, console grouping, confirmation dialog, demo and Help coverage for reuse-change-console.
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { defaultConfig, newRepoConfig } from "../src/server/config.ts";
import { api } from "../src/ui/api.ts";
import { createDemoApi } from "../src/ui/demo/demoApi.ts";
import { HELP_SECTIONS } from "../src/ui/helpContent.tsx";
import type { Card } from "../src/ui/kanban.tsx";
import { LifecycleTimeline, lifecycleTimelineModel } from "../src/ui/lifecycleTimeline.tsx";
import { ConsoleSessionList } from "../src/ui/sessionPanel.tsx";
import { archivePrerequisiteNotice, phaseHandoffChoice } from "../src/ui/sessionState.ts";
import { SessionControls, SessionProvider } from "../src/ui/sessions.tsx";
import type { ChangeSession, ChangeSnapshot, OpenSessionOptions, PhaseHandoff, PullRequest, SessionWorktree } from "../src/shared/types.ts";
import { fakeProfile } from "./sessionHelpers.ts";

const repo = newRepoConfig("/w/acme/demo-ops", true);
const base = defaultConfig();
const config = {
  ...base,
  repos: [repo],
  agentSessions: { ...base.agentSessions, enabled: true, agents: [fakeProfile()], defaultAgent: "fake" },
};

const card = (patch: Partial<Card> = {}): Card => ({
  repoId: repo.id,
  name: "rotate-keys",
  repoName: "demo",
  repoPath: repo.path,
  hue: 0,
  schema: "spec-driven",
  stage: "ready",
  column: "Ready",
  tasks: null,
  artifacts: [
    { id: "proposal", status: "done", required: true },
    { id: "tasks", status: "done", required: true },
  ],
  ...patch,
});

const originalSessions = api.sessions;
const originalOpen = api.openSession;
const originalRetry = api.retryHandoff;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalRaf = globalThis.requestAnimationFrame;
let root: HTMLElement | undefined;
let browser: Window | undefined;

afterEach(() => {
  if (root) render(null, root);
  browser?.happyDOM.abort();
  api.sessions = originalSessions;
  api.openSession = originalOpen;
  api.retryHandoff = originalRetry;
  globalThis.window = originalWindow;
  globalThis.document = originalDocument;
  globalThis.requestAnimationFrame = originalRaf;
  root = undefined;
  browser = undefined;
});

function mountDom() {
  browser = new Window({ url: "http://localhost/repo/r/change/rotate-keys" });
  globalThis.window = browser as unknown as typeof window;
  globalThis.document = browser.document as unknown as Document;
  globalThis.requestAnimationFrame = (fn: FrameRequestCallback) => {
    fn(0);
    return 0;
  };
  root = document.createElement("div");
  document.body.appendChild(root);
  return root;
}

const makeSession = (patch: Partial<ChangeSession>): ChangeSession => ({
  id: "s-draft",
  repoId: repo.id,
  change: "rotate-keys",
  action: "draft",
  agentId: "fake",
  agentName: "Fake",
  state: "running",
  worktreePath: "/w/docs-rotate-keys",
  branch: "docs/rotate-keys",
  createdAt: "2026-11-24T10:00:00Z",
  updatedAt: "2026-11-24T10:00:00Z",
  resumable: true,
  ...patch,
});

test("timeline action continues current console by default, offers fresh console in menu, and confirms before ending running agent", async () => {
  const container = mountDom();
  const runningDraft = makeSession({ id: "s-draft", consoleId: "c-1", consoleSequence: 1 });
  const calls: Array<{ action: string; options?: OpenSessionOptions }> = [];
  api.sessions = async () => ({
    sessions: [runningDraft],
    handoffs: [],
    agents: [{ id: "fake", name: "Fake", available: true }],
    presets: [],
    worktrees: [{ repoId: repo.id, name: "docs-rotate-keys", path: runningDraft.worktreePath, change: "rotate-keys", action: "draft", branch: runningDraft.branch, work: { state: "uncommitted", count: 2 } }],
  });
  api.openSession = async (_r, _c, action, options) => {
    calls.push({ action, options });
    return { ...makeSession({ id: "s-impl", action: "implement", branch: "feat/rotate-keys", consoleId: options?.consoleMode === "fresh" ? "s-impl" : "c-1", consoleSequence: options?.consoleMode === "fresh" ? 1 : 2 }), autoMerge: false };
  };

  await act(() =>
    render(
      <SessionProvider config={config}>
        <SessionControls
          card={card()}
          place="console"
          into={runningDraft}
          suppressSessionStatus
          consoleContext={{ selectedSessionId: runningDraft.id, isGit: true }}
        />
      </SessionProvider>,
      container,
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // Primary button continues the console; clicking it asks confirmation before ending the running agent.
  const mainBtn = container.querySelector<HTMLButtonElement>(".split-main")!;
  expect(mainBtn.textContent).toContain("Implement");
  await act(() => mainBtn.click());
  expect(calls).toHaveLength(0);
  const dialog = container.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("2 uncommitted files");
  expect(dialog.textContent).toContain("feat/rotate-keys");

  // Cancelling leaves the running agent untouched.
  const cancelBtn = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).find((b) => b.textContent === "Cancel")!;
  await act(async () => {
    cancelBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(calls).toHaveLength(0);

  // Confirming starts Implement continuing the same console with confirmEndRunning: true.
  await act(() => mainBtn.click());
  const confirmBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find((b) => b.textContent?.includes("End agent"))!;
  await act(async () => {
    confirmBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(calls).toEqual([
    {
      action: "implement",
      options: { consoleMode: "continue", consoleId: "c-1", sourceSessionId: "s-draft", confirmEndRunning: true },
    },
  ]);

  // Opening the menu offers "Implement in fresh console".
  const arrow = container.querySelector<HTMLButtonElement>(".split-arrow")!;
  await act(() => arrow.click());
  const freshItem = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((b) => b.textContent === "Implement in fresh console")!;
  expect(freshItem).toBeDefined();
  await act(() => freshItem.click());
  const confirmFresh = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find((b) => b.textContent?.includes("fresh console"))!;
  await act(async () => {
    confirmFresh.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(calls[1]).toEqual({
    action: "implement",
    options: { consoleMode: "fresh", sourceSessionId: "s-draft", confirmEndRunning: true },
  });
});

test("archivePrerequisiteNotice explains open PR, stale local default branch, and legacy archive on implementation branch", () => {
  const doneChange = { name: "rotate-keys", stage: "done", archived: undefined, recorded: {} } as ChangeSnapshot;
  const openPr = { number: 42, state: "open", head: "feat/rotate-keys" } as PullRequest;
  const mergedPr = { number: 42, state: "merged", head: "feat/rotate-keys" } as PullRequest;
  const unmergedTree = { work: { state: "pushed", base: "origin/main" }, branch: "feat/rotate-keys" } as SessionWorktree;
  const mergedTree = { work: { state: "merged", base: "origin/main" }, branch: "feat/rotate-keys" } as SessionWorktree;

  expect(archivePrerequisiteNotice(doneChange, openPr, unmergedTree, [], [])).toMatchObject({
    blocked: true,
    message: "Merge #42 to archive",
  });
  expect(archivePrerequisiteNotice(doneChange, mergedPr, unmergedTree, [], [])).toMatchObject({
    blocked: true,
    message: expect.stringContaining("available locally before archiving"),
  });
  expect(archivePrerequisiteNotice(doneChange, mergedPr, mergedTree, [], [])).toEqual({ blocked: false });

  // Legacy archive found on implementation branch shows actionable recovery explanation.
  const legacySession = makeSession({ action: "archive", branch: "feat/rotate-keys", state: "exited" });
  const legacy = archivePrerequisiteNotice(doneChange, mergedPr, mergedTree, [legacySession], []);
  expect(legacy.blocked).toBe(false);
  expect(legacy.legacyArchiveBranch).toBe("feat/rotate-keys");
  expect(legacy.message).toContain("Legacy archive found on feat/rotate-keys");
  expect(legacy.message).toContain("archive worktree");
});

test("phaseHandoffChoice detects cross-worktree transitions and leaves same-worktree and in-place flows alone", () => {
  const draft = makeSession({ id: "s1", action: "draft", branch: "docs/rotate-keys", consoleId: "c1" });
  const impl = makeSession({ id: "s2", action: "implement", branch: "feat/rotate-keys", consoleId: "c1" });
  expect(phaseHandoffChoice([draft], { repoId: repo.id, name: "rotate-keys" }, "implement", draft.id, true)).toMatchObject({
    needsHandoff: true,
    consoleId: "c1",
    targetBranch: "feat/rotate-keys",
  });
  expect(phaseHandoffChoice([impl], { repoId: repo.id, name: "rotate-keys" }, "validate", impl.id, true)).toEqual({ needsHandoff: false });
  expect(phaseHandoffChoice([impl], { repoId: repo.id, name: "rotate-keys" }, "archive", impl.id, true)).toMatchObject({
    needsHandoff: true,
    consoleId: "c1",
    targetBranch: "chore/archive-rotate-keys",
  });
  expect(phaseHandoffChoice([{ ...draft, inPlace: true, branch: undefined }], { repoId: repo.id, name: "rotate-keys" }, "implement", draft.id, true)).toEqual({ needsHandoff: false });
  expect(phaseHandoffChoice([draft], { repoId: repo.id, name: "rotate-keys" }, "implement", draft.id, false)).toEqual({ needsHandoff: false });
});

test("LifecycleTimeline renders handoff notices and ConsoleSessionList groups phases by console", () => {
  const container = mountDom();
  const model = lifecycleTimelineModel({ ...card({ stage: "done" }), created: "2026-11-01" }, [], []);
  render(
    h(LifecycleTimeline, {
      model,
      handoffNotices: {
        Archived: h("span", {}, "Launch failed · Retry Archive · Previous transcript"),
      },
    }),
    container,
  );
  expect(container.querySelector('[data-phase="Archived"] .lifecycle-phase-handoff')?.textContent).toContain("Retry Archive");

  const draft = makeSession({ id: "s1", action: "draft", state: "exited", consoleId: "c1", consoleSequence: 1 });
  const impl = makeSession({ id: "s2", action: "implement", branch: "feat/rotate-keys", state: "exited", consoleId: "c1", consoleSequence: 2 });
  const freshArchive = makeSession({ id: "s3", action: "archive", branch: "chore/archive-rotate-keys", state: "running", consoleId: "c2", consoleSequence: 1 });
  render(
    <SessionProvider config={config}>
      <ConsoleSessionList sessions={[freshArchive, impl, draft]} selected={freshArchive.id} onSelect={() => {}} />
    </SessionProvider>,
    container,
  );
  const labels = Array.from(container.querySelectorAll(".console-group-label")).map((el) => el.textContent);
  expect(labels).toEqual(["Console 1", "Console 2"]);
  const names = Array.from(container.querySelectorAll(".console-session-what")).map((el) => el.textContent);
  // Running console first (Archive), then Console 2 in phase order (Draft -> Implement).
  expect(names).toEqual(["Archive", "Draft artifacts", "Implement"]);
});

test("demo demonstrates continued console seed and supports both continue and fresh console handoffs, and Help documents them", async () => {
  const demo = createDemoApi({ now: () => Date.parse("2026-11-24T12:00:00Z"), latencyMs: 0 });
  const initial = await demo.sessions();
  const rateLimiting = initial.sessions.filter((s): s is ChangeSession => "change" in s && s.change === "add-rate-limiting");
  expect(rateLimiting.length).toBeGreaterThanOrEqual(2);
  expect(new Set(rateLimiting.map((s) => s.consoleId)).size).toBe(1);
  expect(rateLimiting.some((s) => s.conversationResume?.status === "fresh")).toBe(true);

  const state = await demo.state();
  const readyRepo = state.repos.find((r) => r.changes.some((c) => c.stage === "ready" && !c.blocked && c.artifacts.some((a) => a.status !== "done")))!;
  const readyChange = readyRepo.changes.find((c) => c.stage === "ready" && !c.blocked && c.artifacts.some((a) => a.status !== "done"))!;

  // Start Draft on a ready change, then continue its console into Implement.
  const draft = (await demo.openSession(readyRepo.id, readyChange.name, "draft")) as ChangeSession;
  const continued = (await demo.openSession(readyRepo.id, readyChange.name, "implement", {
    consoleMode: "continue",
    consoleId: draft.consoleId ?? draft.id,
    sourceSessionId: draft.id,
    confirmEndRunning: true,
  })) as ChangeSession;
  expect(continued.consoleId).toBe(draft.consoleId ?? draft.id);
  expect(continued.consoleSequence).toBe(2);
  expect(continued.conversationResume?.status).toBe("fresh");

  // Open fresh console after closing continued session.
  await demo.closeSession(continued.id, false);
  const fresh = (await demo.openSession(readyRepo.id, readyChange.name, "implement", { consoleMode: "fresh" })) as ChangeSession;
  expect(fresh.consoleId).toBe(fresh.id);
  expect(fresh.consoleId).not.toBe(continued.consoleId);

  // Help mentions continuing the console and opening a fresh console.
  const helpContainer = mountDom();
  const sessionsHelp = HELP_SECTIONS.find((s) => s.id === "agent-sessions")!;
  render(sessionsHelp.body(), helpContainer);
  expect(helpContainer.textContent).toContain("continues that console");
  expect(helpContainer.textContent).toContain("fresh console");
});

// Keep PhaseHandoff type exercised in this suite.
export type _CheckHandoffType = PhaseHandoff;
