// Cross-worktree change console continuation, fresh console choice, exact conversation resume,
// Archive merge & local-base verification, launch failure retry, concurrency and late delivery isolation.
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFetchHandler, type AppState } from "../src/server/api.ts";
import { LifecycleDeliveryMonitor } from "../src/server/lifecycleDelivery.ts";
import { worktreesDir } from "../src/server/paths.ts";
import { Scanner } from "../src/server/scanner.ts";
import { crossWorktreeResumeLaunch } from "../src/server/sessions/agents.ts";
import type { SessionManager } from "../src/server/sessions/manager.ts";
import { spawnTerminal } from "../src/server/sessions/terminal.ts";
import { groupChangeConsoles, sessionConsoleId } from "../src/shared/consoleGroups.ts";
import type { ChangeSession, PullRequest, Snapshot } from "../src/shared/types.ts";
import { installFakeGh, type GhHarness } from "./ghHelpers.ts";
import { useTempHome } from "./helpers.ts";
import { FAKE_AGENT, git, harness, waitFor, watch } from "./sessionHelpers.ts";

setDefaultTimeout(30_000);

let cleanup: () => Promise<void>;
let gh: GhHarness;
const managers: SessionManager[] = [];

beforeAll(async () => {
  ({ cleanup } = await useTempHome());
  gh = await installFakeGh({});
});

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown();
});

afterAll(async () => {
  gh.restore();
  await cleanup();
});

const CHANGE = "trim-log-noise";
const PROMPTS = { draft: "draft {change}", implement: "implement {change}", validate: "validate {change}", archive: "archive {change}" };

async function commitFiles(worktree: string, files: Record<string, string>, message = "work"): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(worktree, path, ".."), { recursive: true });
    await writeFile(join(worktree, path), content);
  }
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", message);
  return git(worktree, "rev-parse", "HEAD");
}

function makePr(patch: Partial<PullRequest> & { head: string }): PullRequest {
  return {
    number: 42,
    title: `feat: ${CHANGE}`,
    url: "https://github.com/acme/demo-ops/pull/42",
    author: "octo",
    base: "main",
    draft: false,
    state: "open",
    isCrossRepository: false,
    createdAt: new Date().toISOString(),
    review: "none",
    reviewRequestedFromViewer: false,
    checks: "passing",
    mergeable: "mergeable",
    ...patch,
  };
}

test("Drafts to Implementing: continue console vs fresh console, preserving prior transcript and uncommitted edits", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  const manager = h.newManager();
  managers.push(manager);

  const draft = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "draft" })) as ChangeSession;
  const draftWatch = await watch(manager, draft.id);
  await waitFor(() => draftWatch.text().includes("fake-agent ready"), "draft agent ready");
  // Uncommitted local edit in the proposal worktree must survive handoff untouched.
  const scratchPath = join(draft.worktreePath, "proposal-notes.txt");
  await writeFile(scratchPath, "keep-these-proposal-edits\n");

  // Without confirmation, interrupting the running agent is refused and nothing changes.
  await expect(
    manager.open({
      repoId: h.repoId,
      change: CHANGE,
      action: "implement",
      consoleMode: "continue",
      consoleId: sessionConsoleId(draft),
      sourceSessionId: draft.id,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(manager.get(draft.id).state).toBe("running");

  // Continue console into Implementing.
  const impl = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "continue",
    consoleId: sessionConsoleId(draft),
    sourceSessionId: draft.id,
    confirmEndRunning: true,
  })) as ChangeSession;

  expect(impl.id).not.toBe(draft.id);
  expect(impl.branch).toBe(`feat/${CHANGE}`);
  expect(impl.consoleId).toBe(sessionConsoleId(draft));
  expect(impl.consoleSequence).toBe(2);
  expect(impl.continuedFromSessionId).toBe(draft.id);
  // Default profile has no crossWorktreeResume -> fresh conversation, previous transcript reachable.
  expect(impl.conversationResume?.status).toBe("fresh");
  expect(impl.conversationResume?.sourceSessionId).toBe(draft.id);
  const implWatch = await watch(manager, impl.id);
  await waitFor(() => implWatch.text().includes(`implement ${CHANGE}`), "implement prompt");
  expect(implWatch.text()).not.toContain("--resumed");

  // Previous transcript and uncommitted edits are preserved.
  expect(manager.get(draft.id).state).toBe("exited");
  expect(await readFile(scratchPath, "utf8")).toBe("keep-these-proposal-edits\n");
  const replay = await watch(manager, draft.id);
  expect(replay.text()).toContain("fake-agent ready");
  replay.detach();
  draftWatch.detach();
  implWatch.detach();

  // Console grouping keeps Draft -> Implement in phase order under one console.
  const groups = groupChangeConsoles(manager.list().filter((s): s is ChangeSession => "change" in s && s.change === CHANGE));
  expect(groups).toHaveLength(1);
  expect(groups[0].executions.map((s) => s.id)).toEqual([draft.id, impl.id]);

  // Now open Implementing in a fresh console (after ending impl) -> distinct console group.
  await manager.close(impl.id);
  const fresh = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "fresh",
  })) as ChangeSession;
  expect(fresh.consoleId).toBe(fresh.id);
  expect(fresh.consoleId).not.toBe(impl.consoleId);
  expect(fresh.consoleSequence).toBe(1);
  expect(groupChangeConsoles(manager.list().filter((s): s is ChangeSession => "change" in s && s.change === CHANGE))).toHaveLength(2);
});

test("profile with verified crossWorktreeResume resumes exact conversationId across worktrees and never across providers", async () => {
  const h = await harness({
    agent: {
      prompts: PROMPTS,
      crossWorktreeResume: {
        startArgs: ["--conversation-id", "{conversationId}"],
        command: [FAKE_AGENT, "--resume-conv", "{conversationId}", "{prompt}"],
      },
    },
  });
  const manager = h.newManager();
  managers.push(manager);

  const draft = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "draft" })) as ChangeSession;
  expect(draft.conversationId).toBeDefined();
  expect(draft.conversationIdProfile).toBe("fake");
  const draftWatch = await watch(manager, draft.id);
  await waitFor(() => draftWatch.text().includes(`--conversation-id`), "initial conversation id arg");
  expect(draftWatch.text()).toContain(draft.conversationId!);
  draftWatch.detach();

  const impl = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "continue",
    consoleId: sessionConsoleId(draft),
    sourceSessionId: draft.id,
    confirmEndRunning: true,
  })) as ChangeSession;

  expect(impl.conversationResume).toEqual({ status: "resumed", sourceSessionId: draft.id });
  expect(impl.conversationId).toBe(draft.conversationId);
  const implWatch = await watch(manager, impl.id);
  await waitFor(() => implWatch.text().includes("--resume-conv"), "resumed conversation arg");
  expect(implWatch.text()).toContain(draft.conversationId!);
  implWatch.detach();

  // Cross-provider refusal: never resume one profile's conversationId under another profile.
  const otherProfile = { ...h.config.agentSessions.agents[0], id: "other", name: "Other Agent" };
  expect(crossWorktreeResumeLaunch(otherProfile, draft, "archive trim-log-noise")).toMatchObject({ resumed: false });
  // Legacy record with no conversationId: never infer one.
  expect(crossWorktreeResumeLaunch(h.config.agentSessions.agents[0], { ...draft, conversationId: undefined }, "implement trim-log-noise")).toMatchObject({ resumed: false });
});

test("Implementing to Archived: stale merge evidence blocks Archive; merged in local base allows continue and fresh console", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  const change = h.snapshot.repos[0].changes.find((c) => c.name === CHANGE)!;
  let prs: PullRequest[] = [];
  const manager = h.newManager({ listPullRequests: async () => prs });
  managers.push(manager);

  const impl = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "implement" })) as ChangeSession;
  const implWatch = await watch(manager, impl.id);
  await waitFor(() => implWatch.text().includes("fake-agent ready"), "implement agent ready");
  const implCommit = await commitFiles(impl.worktreePath, { "src/feature.ts": "export const v = 1;\n" }, "feat: implement");
  // Also leave an uncommitted scratch file in the implementation worktree to verify preservation.
  await writeFile(join(impl.worktreePath, "local-scratch.txt"), "keep-me\n");
  Object.assign(change, { stage: "done", subState: "validate" });

  // 1. Open PR blocks Archive without stopping the implementation agent.
  prs = [makePr({ head: `feat/${CHANGE}`, headOid: implCommit, state: "open" })];
  await expect(
    manager.open({ repoId: h.repoId, change: CHANGE, action: "archive", consoleMode: "continue", confirmEndRunning: true }),
  ).rejects.toThrow("Merge implementation PR #42 before archiving.");
  expect(manager.get(impl.id).state).toBe("running");
  expect(await stat(join(worktreesDir(), h.repoId, `archive-${CHANGE}`)).catch(() => undefined)).toBeUndefined();

  // 2. Stale merge evidence: PR says merged on GitHub, but local main does NOT contain implCommit yet!
  prs = [makePr({ head: `feat/${CHANGE}`, headOid: implCommit, state: "merged" })];
  await expect(
    manager.open({ repoId: h.repoId, change: CHANGE, action: "archive", consoleMode: "continue", confirmEndRunning: true }),
  ).rejects.toThrow(/does not contain it locally yet|fetch or pull first/i);
  expect(manager.get(impl.id).state).toBe("running");
  expect(await stat(join(worktreesDir(), h.repoId, `archive-${CHANGE}`)).catch(() => undefined)).toBeUndefined();

  // 3. Squash-merge the implementation into local main (different commit SHA, same file content -> contentIsInBase!).
  await commitFiles(h.repoPath, { "src/feature.ts": "export const v = 1;\n" }, "squash: feat implement");

  // Continue console into Archive (needs agent because subState is "validate").
  const archive = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "archive",
    consoleMode: "continue",
    consoleId: sessionConsoleId(impl),
    sourceSessionId: impl.id,
    confirmEndRunning: true,
  })) as ChangeSession;
  expect(archive.branch).toBe(`chore/archive-${CHANGE}`);
  expect(archive.consoleId).toBe(sessionConsoleId(impl));
  expect(archive.consoleSequence).toBe(2);
  expect(archive.continuedFromSessionId).toBe(impl.id);
  // Archive worktree contains the merged implementation file from main!
  expect(await readFile(join(archive.worktreePath, "src/feature.ts"), "utf8")).toBe("export const v = 1;\n");
  // Prior implementation worktree & uncommitted scratch file remain preserved!
  expect(manager.get(impl.id).state).toBe("exited");
  expect(await readFile(join(impl.worktreePath, "local-scratch.txt"), "utf8")).toBe("keep-me\n");
  implWatch.detach();

  // Fresh console for Archive is also supported and leaves the previous console accessible.
  await manager.close(archive.id);
  const freshArchive = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "archive",
    consoleMode: "fresh",
  })) as ChangeSession;
  expect(freshArchive.branch).toBe(`chore/archive-${CHANGE}`);
  expect(freshArchive.consoleId).toBe(freshArchive.id);
  expect(freshArchive.consoleId).not.toBe(archive.consoleId);
});

test("Server-only (zero-token) Archive works in both continued and fresh consoles without spawning an agent", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  // Mark all tasks checked in the fixture change so zero-token archive's task gate passes.
  await commitFiles(h.repoPath, { [`openspec/changes/${CHANGE}/tasks.md`]: "# Tasks\n\n- [x] 1.1 Complete task\n" }, "docs: complete tasks");
  const bare = `${h.repoPath}-remote.git`;
  git(h.repoPath, "init", "--bare", "-q", bare);
  git(h.repoPath, "remote", "add", "origin", "https://github.com/acme/demo-ops.git");
  git(h.repoPath, "config", "remote.origin.pushurl", bare);
  const change = h.snapshot.repos[0].changes.find((c) => c.name === CHANGE)!;
  let spawned = 0;
  const manager = h.newManager({
    listPullRequests: async () => [makePr({ head: `feat/${CHANGE}`, state: "merged" })],
    createPullRequest: async () => ({ ok: true, url: "https://github.com/acme/demo-ops/pull/99" }),
    spawnTerminal: (opts) => {
      spawned++;
      return spawnTerminal(opts);
    },
  });
  managers.push(manager);

  const impl = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "implement" })) as ChangeSession;
  expect(spawned).toBe(1);
  Object.assign(change, { stage: "done", subState: "complete", specsSynced: true });

  const archived = await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "archive",
    consoleMode: "continue",
    consoleId: sessionConsoleId(impl),
    sourceSessionId: impl.id,
    confirmEndRunning: true,
  });
  expect(spawned).toBe(1); // No agent spawned for zero-token archive!
  expect(archived.shipped).toBe(true);
  expect(archived.state).toBe("exited");
  expect(archived.exitCode).toBe(0);
  expect((archived as ChangeSession).consoleId).toBe(sessionConsoleId(impl));
  expect((archived as ChangeSession).consoleSequence).toBe(2);
  expect(archived.branch).toBe(`chore/archive-${CHANGE}`);
  expect(manager.get(impl.id).state).toBe("exited");
});

test("launch failure after stopping source preserves previous transcript and worktree and exposes retry with the same destination", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  let failNextSpawn = false;
  const manager = h.newManager({
    spawnTerminal: (opts) => {
      if (failNextSpawn) {
        failNextSpawn = false;
        throw new Error("simulated pty launch failure");
      }
      return spawnTerminal(opts);
    },
  });
  managers.push(manager);

  const draft = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "draft" })) as ChangeSession;
  const draftWatch = await watch(manager, draft.id);
  await waitFor(() => draftWatch.text().includes("fake-agent ready"), "draft ready");
  await writeFile(join(draft.worktreePath, "draft-edit.txt"), "untouched-draft\n");

  failNextSpawn = true;
  await expect(
    manager.open({
      repoId: h.repoId,
      change: CHANGE,
      action: "implement",
      consoleMode: "continue",
      consoleId: sessionConsoleId(draft),
      sourceSessionId: draft.id,
      confirmEndRunning: true,
    }),
  ).rejects.toThrow("simulated pty launch failure");

  // Source stopped cleanly, its transcript and edits remain intact, and one failed handoff is recorded for retry.
  expect(manager.get(draft.id).state).toBe("exited");
  expect(await readFile(join(draft.worktreePath, "draft-edit.txt"), "utf8")).toBe("untouched-draft\n");
  expect(manager.handoffs()).toHaveLength(1);
  const failed = manager.handoffs()[0];
  expect(failed).toMatchObject({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "continue",
    consoleId: sessionConsoleId(draft),
    sourceSessionId: draft.id,
    destinationBranch: `feat/${CHANGE}`,
    state: "failed",
  });

  // Reloading a fresh manager from disk preserves the failed handoff for retry.
  const reloaded = h.newManager();
  managers.push(reloaded);
  await reloaded.init();
  expect(reloaded.handoffs()).toHaveLength(1);
  expect(reloaded.handoffs()[0].id).toBe(failed.id);

  // Retry via API resumes the exact same handoff with the same destination without altering source work.
  const state: AppState = {
    config: h.config,
    scanner: new Scanner(() => h.config, { persist: false }, h.snapshot),
    sessions: reloaded,
  };
  const handler = createFetchHandler({ state, indexHtml: "" });
  const retryRes = await handler(
    new Request("http://127.0.0.1/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://127.0.0.1" },
      body: JSON.stringify({ retryHandoffId: failed.id }),
    }),
  );
  expect(retryRes.status).toBe(201);
  const retried = (await retryRes.json()) as ChangeSession;
  expect(retried.branch).toBe(failed.destinationBranch);
  expect(retried.worktreePath).toBe(failed.destinationWorktreePath);
  expect(retried.consoleId).toBe(failed.consoleId);
  expect(retried.continuedFromSessionId).toBe(draft.id);
  expect(reloaded.handoffs()).toHaveLength(0);
  expect(await readFile(join(draft.worktreePath, "draft-edit.txt"), "utf8")).toBe("untouched-draft\n");
  draftWatch.detach();
});

test("phase handoff serializes with Ship and concurrent starts/resumes so at most one agent runs", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  await commitFiles(h.repoPath, { [`openspec/changes/${CHANGE}/tasks.md`]: "# Tasks\n\n- [x] 1.1 Complete task\n" }, "docs: complete tasks");
  const bare = `${h.repoPath}-remote.git`;
  git(h.repoPath, "init", "--bare", "-q", bare);
  git(h.repoPath, "remote", "add", "origin", "https://github.com/acme/demo-ops.git");
  git(h.repoPath, "config", "remote.origin.pushurl", bare);
  const events: string[] = [];
  let releasePr!: () => void;
  const prStarted = new Promise<void>((resolve) => {
    releasePr = resolve;
  });
  let finishPr!: () => void;
  const prGate = new Promise<void>((resolve) => {
    finishPr = resolve;
  });
  const manager = h.newManager({
    createPullRequest: async () => {
      events.push("ship:pr-start");
      releasePr();
      await prGate;
      events.push("ship:pr-done");
      return { ok: true, url: "https://github.com/acme/demo-ops/pull/77" };
    },
  });
  managers.push(manager);

  const draft = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "draft" })) as ChangeSession;
  await writeFile(join(draft.worktreePath, "openspec/changes", CHANGE, "notes.md"), "draft note\n");

  const shipPromise = manager.ship(draft.id);
  await prStarted;

  // Start two concurrent handoffs while Ship is in progress.
  const handoff1 = manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "continue",
    consoleId: sessionConsoleId(draft),
    sourceSessionId: draft.id,
    confirmEndRunning: true,
  });
  const handoff2 = manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "implement",
    consoleMode: "continue",
    consoleId: sessionConsoleId(draft),
    sourceSessionId: draft.id,
    confirmEndRunning: true,
  });

  // Ship has not finished yet, so draft is still running.
  expect(manager.get(draft.id).state).toBe("running");
  finishPr();

  const [shipped, first, second] = await Promise.all([shipPromise, handoff1, handoff2]);
  expect(shipped.shipped).toBe(true);
  expect(events).toEqual(["ship:pr-start", "ship:pr-done"]);
  // Second concurrent handoff sees the running destination session rather than spawning a second agent.
  expect(first.id).toBe(second.id);
  const running = manager.list().filter((s) => s.state === "running");
  expect(running).toHaveLength(1);
  // Attempting to resume the ended draft session while implementation runs is refused.
  await expect(manager.resume(draft.id)).rejects.toMatchObject({ status: 409 });
});

test("late implementation delivery during Archive updates only Implementing, and legacy archive on implementation branch cannot ship", async () => {
  const h = await harness({ agent: { prompts: PROMPTS } });
  const change = h.snapshot.repos[0].changes.find((c) => c.name === CHANGE)!;
  let deliverResolve!: (value: { pullRequestUrl: string; pullRequestNumber: number }) => void;
  let deliverStarted!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    deliverStarted = resolve;
  });
  const manager = h.newManager({
    listPullRequests: async () => [makePr({ head: `feat/${CHANGE}`, state: "merged" })],
  });
  managers.push(manager);

  const deliveryPath = join(worktreesDir(), "late-delivery-test.json");
  const monitor = new LifecycleDeliveryMonitor(
    {
      getConfig: () => h.config,
      getSnapshot: () => h.snapshot as Snapshot,
      listSessions: () => manager.list(),
      completion: (id) => manager.managedCompletion(id),
      readReports: () => manager.readReports(),
      deliver: () =>
        new Promise((resolve) => {
          deliverResolve = resolve;
          deliverStarted();
        }),
    },
    deliveryPath,
  );
  await monitor.init();

  const impl = (await manager.open({ repoId: h.repoId, change: CHANGE, action: "implement" })) as ChangeSession;
  Object.assign(change, { stage: "done", subState: "validate", tasks: { done: 2, total: 2, awaiting: 0 } });
  await manager.confirmPhaseComplete(impl.id, impl.managedActionId!);

  await monitor.observe();
  // Second matching snapshot triggers implementation delivery (paused in flight).
  const observePromise = monitor.observe();
  await startedPromise;

  // User advances console to Archive while implementation delivery is still finishing.
  const archive = (await manager.open({
    repoId: h.repoId,
    change: CHANGE,
    action: "archive",
    consoleMode: "continue",
    consoleId: sessionConsoleId(impl),
    sourceSessionId: impl.id,
    confirmEndRunning: true,
  })) as ChangeSession;
  expect(archive.branch).toBe(`chore/archive-${CHANGE}`);

  // Late implementation delivery settles now.
  deliverResolve({ pullRequestUrl: "https://github.com/acme/demo-ops/pull/42", pullRequestNumber: 42 });
  await observePromise;

  const records = monitor.list(h.repoId, CHANGE);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    phase: "implementation",
    sessionId: impl.id,
    branch: `feat/${CHANGE}`,
    pullRequestNumber: 42,
    state: "waiting-to-merge",
  });

  // A legacy archive session on the implementation branch is refused when trying to ship.
  const legacySession = manager.get(impl.id) as ChangeSession;
  legacySession.action = "archive";
  await writeFile(join(legacySession.worktreePath, "legacy.txt"), "legacy-archive\n");
  await expect(manager.shipSession(legacySession.id)).rejects.toMatchObject({ status: 409 });
});
