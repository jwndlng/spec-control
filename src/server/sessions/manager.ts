import { readShipTaskDocument, readShipTasks, tasksSettled } from "./taskSummary.ts";
import { confirmAllTasks } from "../taskConfirmation.ts";
import { FINISH_TASKS_PROMPT, FINISH_CHECKS_PROMPT, CONVENTIONAL_COMMITS_SHIP_SENTENCE, type LifecycleDeliveryRecord, type ShipOperationStage, type ShipRequest, type ShipOperationStatus } from "../../shared/types.ts";
// Session manager (design.md D15–D17). A session is an agent CLI running in a terminal inside the change's own git
// worktree. The manager creates the worktree, starts the process, keeps a scrollback for late or returning viewers,
// fans output out to attached terminals and takes their input. It does not interpret what the agent prints.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { blockedReason } from "../../shared/dependencies.ts";
import { nextConsoleSequence, needsDifferentWorktree, sessionConsoleId } from "../../shared/consoleGroups.ts";
import { availableActions, changeSessions, pastDraftingReason, isChangeless, isConsole, isIntegration, isProjectConsole, OPEN_SESSION_STATES, projectConsoleSessions, repoAgentEnabled, SESSION_ACTIONS, SHIPPABLE_WORK, type AgentAvailability, type AgentProfile, type ChangeSession, type Config, type ConsoleHandoffMode, type ConsoleSession, type IntegrationSession, type MergeResult, type OpenSessionOptions, type PhaseHandoff, type PrTitleConvention, type ProjectConsoleLike, type ProjectConsoleSession, type ChangeSnapshot, type RepoPullRequests, type RepoSnapshot, type Session, type SessionAction, type SessionWorktree, type Snapshot, type WorkStatus, type MergeAsked, type PromptResult, type PullRequest, type RepoConfig, type ShipResult, type AutoMergePromptResult, type StartResult, type SessionCleanup, type StaleCleanupResult } from "../../shared/types.ts";
import { isEndedProposalSession, isProposalSession, proposalBranch, receivingSession, runningProposalSession, sessionBranch } from "../../shared/sessionBranch.ts";
import { isBranchName, isCleaningUp } from "../cleanup.ts";
import { isDismissing } from "../dismissChange.ts";
import { canonicalPath, dashboardHome, worktreesDir } from "../paths.ts";
import { CHANGE_NAME, LocalRepoSource } from "../source.ts";
import { assignsConversationId, crossWorktreeResumeLaunch, resolveModel, agentEnv, agentFor, availability, carryOverPrompt, consoleAgentOf, defaultAgentOf, presetAvailability, integratePrompt, launchCommand, launchWithoutPrompt, mergePrompt, openingPrompt, removeDuplicatePrompt, resolveConflictsPrompt, resumeLaunch, shipPrompt, typedForm, withPermissionArgs, type Launch } from "./agents.ts";
import { consoleFolderProblem, prepareConsoleFolder } from "./consoleFolder.ts";
import { editorArgv, EditorError, editorCommand, editorFound, openEditor } from "./editor.ts";
import type { SessionActivity } from "../activity/events.ts";
import { isBusy } from "../keepAwake.ts";
import { ACTIVITY_FILE_ENV, readCompletionReport, readReport, STATE_FILE_ENV, terminalRepliesOnly, type Report, type ReportedState } from "./reportedState.ts";
import { SessionStore } from "./store.ts";
import { submitText, validSubmission, type SubmitOptions } from "./submit.ts";
import { KILL_GRACE_MS, spawnTerminal, type TerminalProcess } from "./terminal.ts";
import { baseRef, contentIsInBase, headCommit, listWorktrees, readWorkStatus, shipsOnlyOpenSpec, WORKTREE_NAME } from "./workStatus.ts";
import { currentBranch, defaultBranch, hasLocalBranch, originUrl, worktrees as listCheckouts } from "../git.ts";
import { frameworkById } from "../frameworks/registry.ts";
import { conflictSignal } from "../../shared/conflictSignal.ts";
import { isArchiveBranch, isImplementationPullRequest, mergedImplementation, linkedPullRequest, phasePullRequest } from "../../shared/pullRequestLink.ts";
import { mergeReady, pullRequestReadiness, readinessDetail } from "../../shared/pullRequestReadiness.ts";
import { BackgroundCleanups, removalOutcome, staleOutcome } from "./backgroundCleanup.ts";
import { checkWorktreeRemovable, copyChangeIfMissing, ensureWorktree, implementStartPoint, linkedWorktreeOf, NoCommitError, removeWorktree, UnknownBranchError, WorktreeMismatchError, type Removable } from "./worktree.ts";
import { assertDirectoryNoSymlinks, recordBranchInWorktree } from "../frameworks/worktreeMetadata.ts";
import { abortWorktreeCherryPick, cherryPickWorktreeCommit, commitWorktreeAll, pushWorktreeBranch } from "../gitWrite.ts";
import { createPullRequest, githubRepoFromRemote, mergePullRequest } from "../gh.ts";
import { openSpec } from "../frameworks/openspec/index.ts";
import { DEFAULT_SCHEMA } from "../frameworks/openspec/adapter.ts";
import { resolvePermissionPolicy } from "./permissionResolver.ts";
import { permissionAdapters } from "./permissionAdapters.ts";
import { lifecycleContentHash, lifecycleProposalScope } from "../lifecycleDelivery.ts";
import { resolveOpenSpecWorkflow, WorkflowUnavailableError, type OpenSpecAction, type WorkflowCommand, type WorkflowResolution } from "../frameworks/openspec/workflow.ts";

export const SCROLLBACK_BYTES = 1024 * 1024;

async function lifecycleShipStillSafe(session: ChangeSession, record: LifecycleDeliveryRecord): Promise<boolean> {
  const operation = session.shipOperation;
  if (operation?.checkpointId !== record.id || !["unknown", "failed"].includes(operation.state)) return false;
  const [status, head] = await Promise.all([
    Bun.spawn(["git", "status", "--porcelain=v1", "-z"], { cwd: session.worktreePath, stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }),
    Bun.spawn(["git", "rev-parse", "HEAD"], { cwd: session.worktreePath, stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }),
  ]);
  const [statusText, statusCode, headText, headCode] = await Promise.all([new Response(status.stdout).text(), status.exited, new Response(head.stdout).text(), head.exited]);
  if (statusCode !== 0 || statusText !== "" || headCode !== 0 || !record.head) return false;
  if (headText.trim() === record.head) return true;
  const ancestry = Bun.spawn(["git", "merge-base", "--is-ancestor", record.head, "HEAD"], { cwd: session.worktreePath, stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });
  return (await ancestry.exited) === 0;
}
const TYPE_PROMPT_DELAY_MS = 1500;
const OUTPUT_STAMP_MS = 5000;
/**
 * How long output after a resize or after input the dashboard passed on is taken for the agent answering it — a redraw,
 * an echo — rather than for work: relayed and kept, but not stamped as the last output (agent-sessions spec, at most 3 s).
 */
export const ECHO_WINDOW_MS = 2000;
const WORKTREES_TTL_MS = 15_000;
/** How long shutdown waits for an agent it sent `SIGKILL` before reporting it and going on. */
const FORCED_EXIT_WAIT_MS = 1000;
function completionReportInstruction(session: ChangeSession, action: SessionAction = session.action): string {
  if (!session.managedActionId || !["draft", "implement", "fastForward", "archive"].includes(action)) return "";
  const report = JSON.stringify({ kind: "phase-complete", actionId: session.managedActionId, phase: action, revision: 1 });
  return `When done, write ${report} to ${STATE_FILE_ENV}.`;
}
/** Read only a regular description artifact in this session's own checkout. */
async function shipDescription(session: ChangeSession): Promise<string> {
  const fallback = `Review the OpenSpec artifacts for ${session.change}.`;
  if (!session.change || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(session.change)) return fallback;
  const path = join(session.worktreePath, "openspec", "changes", session.change, "pull-request.md");
  try {
    for (const directory of [session.worktreePath, join(session.worktreePath, "openspec"), join(session.worktreePath, "openspec", "changes"), join(session.worktreePath, "openspec", "changes", session.change)]) {
      if (!(await lstat(directory)).isDirectory()) return fallback;
    }
    if (!(await lstat(path)).isFile()) return fallback;
    const description = (await readFile(path, "utf8")).trim();
    return description || fallback;
  } catch {
    return fallback;
  }
}

export class SessionError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly handoff?: PhaseHandoff,
  ) {
    super(message);
  }
}

/**
 * Archiving gets a worktree of its own: the implementation worktree of the same change may still exist, on an old base.
 * So does a Draft session that ships its proposal (`proposal`), so that Implement, which reuses a worktree by name, never
 * lands on the proposal's branch.
 */
export function worktreeName(action: SessionAction, change: string, { proposal = false, removeDuplicate = false }: { proposal?: boolean; removeDuplicate?: boolean } = {}): string {
  if (action === "archive") return removeDuplicate ? `remove-duplicate-${change}` : `archive-${change}`;
  return action === "draft" && proposal ? `docs-${change}` : change;
}

export { sessionBranch };

/** The steps that may end a running proposal session to start: never Draft, which goes into it, and never Fast-forward. */
const ENDS_PROPOSAL: readonly SessionAction[] = ["implement", "validate", "archive"];

const NOT_A_CHANGE = "this is the main console, which belongs to no change";
const NOT_A_CHANGE_INTEGRATING = "this session is setting a repository up for OpenSpec, so it belongs to no change";
const NOT_A_CHANGE_PROJECT = "this is the project's console, which belongs to no change";
const notAChange = (session: Session) => (isIntegration(session) ? NOT_A_CHANGE_INTEGRATING : isProjectConsole(session) ? NOT_A_CHANGE_PROJECT : NOT_A_CHANGE);

/** An adopted worktree was created outside the dashboard; removing it is its owner's call, however clean it is. */
const NOT_OURS: Removable = { removable: false, reason: "this worktree was not created by the dashboard (the session adopted it), so it is kept" };

/** Another session works in the worktree being removed: it is kept, however clean it is (harden-session-lifecycle D4). */
const RUNNING_HERE: Removable = { removable: false, reason: "a session is running in this worktree" };

/**
 * The one-line form of a prompt the dashboard types, checked against the rules for submitted text before anything is
 * started, restarted or recorded for it (harden-session-lifecycle D1). A prompt that cannot be typed refuses the request.
 */
function typable(prompt: string): string {
  const typed = typedForm(prompt);
  if (validSubmission(typed as unknown)) return typed;
  const why = typed.length > 4096 ? `it is ${typed.length} characters long as one line, and at most 4096 can be typed` : typed.length === 0 ? "it is empty" : "it holds a control character";
  throw new SessionError(400, `the prompt cannot be typed into the agent's terminal: ${why}`);
}

/** How a prompt reaches the agent — as an argument, or typed after start-up through `resume` or a command without `{prompt}`. */
function checkedLaunch(
  agent: AgentProfile,
  prompt: string,
  resume?: string[],
  model?: string,
  policy?: import("../../shared/types.ts").AgentPermissionPolicy,
  extraPermissionArgs: string[] = [],
  conversationId?: string,
  explicitLaunch?: Launch,
): Launch {
  const launch = explicitLaunch
    ? { ...explicitLaunch, argv: [...explicitLaunch.argv] }
    : resume
      ? { argv: resume, typed: prompt }
      : launchCommand(agent, prompt, model, conversationId);
  if (policy) {
    const adapterArgs = permissionAdapters.resolve(agent.id).preview(agent, policy).args;
    launch.argv = withPermissionArgs(agent, launch.argv, [...adapterArgs, ...extraPermissionArgs]);
  }
  return launch.typed === undefined ? launch : { ...launch, typed: typable(launch.typed) };
}

/** Whether `path` is `folder` or lies inside it; both canonical. */
function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);
}

/** A running session as a refusal names it. */
function describeSession(session: Session): string {
  if (isConsole(session)) return "the main console";
  if (isIntegration(session)) return `the integration of ${session.folder}`;
  if (isProjectConsole(session)) return "the project's console";
  return `a session for the change ${session.change}`;
}

/** Keeps the last `limit` bytes of terminal output, for viewers that attach later. */
export class Scrollback {
  private chunks: Uint8Array[] = [];
  private size = 0;
  constructor(private readonly limit = SCROLLBACK_BYTES) {}

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.limit && this.chunks.length > 1) this.size -= (this.chunks.shift() as Uint8Array).length;
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

type Viewer = (chunk: Uint8Array) => void;

interface Live {
  proc?: TerminalProcess;
  scrollback: Scrollback;
  viewers: Set<Viewer>;
  lastStamp: number;
  /** When the process was started: a report written before that belongs to an earlier run. */
  startedAt: number;
  /** Until when output is the echo of a resize or of input, not activity (`ECHO_WINDOW_MS`). */
  echoUntil: number;
  /** When the user last gave the session input — not counting the replies a browser terminal sends by itself. */
  lastUserInputAt: number;
  /** The report read last from the state file, kept so an unchanged file is not read again. */
  report?: Report & { size: number };
  activityReport?: Report & { size: number };
  completionReport?: import("../../shared/types.ts").ManagedCompletionReport;
  /** The word of that report while it is current (see `readReports`); keep-awake's input, never the badge's. */
  current?: ReportedState;
  /** Tail of the submissions to this terminal: they run one after another so text and Enter never interleave. */
  submitting?: Promise<unknown>;
}

export interface ManagerDeps {
  getConfig: () => Config;
  getSnapshot: () => Snapshot;
  triggerScan?: () => void;
  store?: SessionStore;
  refreshPullRequests?: (repoId: string) => Promise<void>;
  listPullRequests?: (repoId: string) => Promise<readonly PullRequest[]>;
  /** Test seam for the OpenSpec CLI capability probe used before a managed action starts. */
  workflowCommand?: WorkflowCommand;
  /** Test seam for deterministic PR creation outcomes, including a timed-out/unknown remote result. */
  createPullRequest?: typeof createPullRequest;
  /** Test seam for terminal spawning (used to test launch failure after stopping a source agent). */
  spawnTerminal?: typeof spawnTerminal;
  /** Test seam; the real delay gives an agent time to draw its prompt before text is typed into it. */
  typePromptDelayMs?: number;
  /** Test seam for `ECHO_WINDOW_MS`. */
  echoWindowMs?: number;
  /** Test seam for how long a submission waits for its echo and before Enter. */
  submitTimings?: SubmitOptions;
  /** Told when a session starts, ends or ships, for the activity feed. Never consulted for any decision. */
  onActivity?: (session: ChangeSession, activity: SessionActivity) => void;
  /** Told when an integration session has ended, so its folder can be re-checked for the marker. */
  onIntegrationEnded?: (session: IntegrationSession) => void;
  /** Told after a session's agent started (or failed to) and after one ended, so keep-awake re-evaluates at once. */
  onRunningChanged?: () => void;
}

export function defaultShipTitle(
  session: ChangeSession,
  convention: PrTitleConvention | undefined,
  latestCommitSubject?: string,
  worktreeCleanAndAhead?: boolean
): string {
  if (isProposalSession(session)) {
    return convention === "conventional-commits"
      ? `docs(openspec): add ${session.change}`
      : `Add OpenSpec proposal ${session.change}`;
  }
  if (session.action === "archive") {
    return convention === "conventional-commits"
      ? `chore(openspec): archive ${session.change}`
      : `Archive OpenSpec change ${session.change}`;
  }
  if (worktreeCleanAndAhead && latestCommitSubject) {
    return latestCommitSubject;
  }
  return convention === "conventional-commits"
    ? `feat: ${session.change}`
    : session.change;
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  private handoffsMap = new Map<string, PhaseHandoff>();
  private live = new Map<string, Live>();
  private shipPreviews = new Map<string, { token: string; fingerprint: string; at: number }>();
  /** `end` started by an exit handler and not finished yet: its writes are what `close` and `shutdown` must wait for. */
  private ending = new Map<string, Promise<void>>();
  private readonly store: SessionStore;
  private readonly shipping = new Map<string, Promise<ShipResult>>();
  private worktreeCache?: { at: number; list: Promise<SessionWorktree[]> };
  /** Sessions being stopped as the source of a phase handoff: suppress exit auto-ship while the change lock is held. */
  private handingOffSourceIds = new Set<string>();

  private async permissionLaunch(
    session: ChangeSession,
    agent: AgentProfile,
    prompt: string,
    resume?: string[],
    model?: string,
    rawArgv?: string[],
    conversationId?: string,
    explicitLaunch?: Launch,
  ): Promise<Launch> {
    if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);
    const config = this.deps.getConfig();
    const policy = resolvePermissionPolicy(config, session.repoId, session.change);
    const profile = session.permissionProfile ?? policy.profile;
    session.permissionProfile ??= profile;
    const resolvedPolicy = { ...policy, profile };
    const adapter = permissionAdapters.resolve(agent.id).preview(agent, resolvedPolicy);
    if (explicitLaunch) return checkedLaunch(agent, prompt, undefined, model, resolvedPolicy, [], undefined, explicitLaunch);
    if (rawArgv || (resume && prompt === "")) return { argv: withPermissionArgs(agent, rawArgv ?? resume!, adapter.args), ...(prompt ? { typed: typable(prompt) } : {}) };
    return checkedLaunch(agent, prompt, resume, model, resolvedPolicy, [], conversationId);
  }
  /** Sessions being ended because their auto-merge pull request merged: their end is reported once, as that. */
  private autoEnding = new Set<string>();
  /** Sessions the automatic Merge is deciding about: taken before the first await, so two queries send once (D4). */
  private merging = new Set<string>();
  /** Per `repoId` and change, the tail of its starts and worktree removals: one at a time (harden-session-lifecycle D3). */
  private changeLocks = new Map<string, Promise<unknown>>();
  /** Worktree cleanups confirmed with an end and carried on after it (cleanup-background); recorded on each session. */
  private readonly cleanups = new BackgroundCleanups((session) => this.touch(session));

  constructor(private readonly deps: ManagerDeps) {
    this.store = deps.store ?? new SessionStore();
  }

  /** Loads stored sessions. A terminal cannot outlive the dashboard, so anything recorded as running has ended. */
  async init(): Promise<void> {
    for (const session of await this.store.loadAll()) {
      this.sessions.set(session.id, session);
      if (session.shipOperation?.state === "running") {
        session.shipOperation = {
          ...session.shipOperation,
          state: "unknown",
          updatedAt: new Date().toISOString(),
          error: "The dashboard stopped during Ship; the remote outcome is unknown. Retry Ship to reconcile it.",
        };
        await this.touch(session);
      }
      if (session.state === "running") await this.end(session, null, "the dashboard was restarted while this session was running");
      // A background cleanup cannot outlive the dashboard either: say it was cut off, so the user can confirm it again.
      if (!isChangeless(session) && BackgroundCleanups.markInterrupted(session)) await this.touch(session);
    }
    let changedHandoffs = false;
    for (const handoff of await this.store.loadHandoffs()) {
      if (handoff.state !== "failed") {
        handoff.state = "failed";
        handoff.error = "the dashboard stopped while handing off this phase; retry to continue";
        handoff.updatedAt = new Date().toISOString();
        changedHandoffs = true;
      }
      this.handoffsMap.set(handoff.id, handoff);
    }
    if (changedHandoffs) await this.saveHandoffs();
  }

  handoffs(): PhaseHandoff[] {
    return [...this.handoffsMap.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private protectedSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const handoff of this.handoffsMap.values()) {
      if (handoff.sourceSessionId) ids.add(handoff.sourceSessionId);
    }
    return ids;
  }

  private async saveHandoffs(): Promise<void> {
    await this.store.saveHandoffs([...this.handoffsMap.values()]);
  }

  private async clearHandoffsFor(repoId: string, change: string, action?: SessionAction): Promise<void> {
    let removed = false;
    for (const [id, handoff] of this.handoffsMap) {
      if (handoff.repoId === repoId && handoff.change === change && (action === undefined || handoff.action === action)) {
        this.handoffsMap.delete(id);
        removed = true;
      }
    }
    if (removed) await this.saveHandoffs();
  }

  agents(): AgentAvailability[] {
    return availability(this.deps.getConfig());
  }

  /** Presets that are not configured yet, marked with whether their executable was found (Settings). */
  presets(): AgentAvailability[] {
    return presetAvailability(this.deps.getConfig());
  }

  list(): Session[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Records that an integration session's folder was confirmed and saves it. Returns false when it already was, or the
   * session is unknown: each integration session confirms its folder at most once.
   */
  async recordIntegrationConfirmed(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session || !isIntegration(session) || session.confirmedAt !== undefined) return false;
    session.confirmedAt = new Date().toISOString();
    await this.touch(session);
    return true;
  }

  get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new SessionError(404, "unknown session");
    return session;
  }

  /** The current process's action-bound completion intent, never restored from a session record. */
  managedCompletion(id: string): import("../../shared/types.ts").ManagedCompletionReport | undefined {
    const session = this.get(id);
    const report = this.live.get(id)?.completionReport;
    if (!isChangeless(session) && session.managedActionId && session.phaseCompletionConfirmedActionId === session.managedActionId) {
      return { kind: "phase-complete", actionId: session.managedActionId, phase: session.action as import("../../shared/types.ts").ManagedActionPhase, revision: session.phaseCompletionConfirmedRevision ?? 1 };
    }
    return !isChangeless(session) && report !== undefined && report.actionId === session.managedActionId && report.phase === session.action ? report : undefined;
  }

  /** Explicit recovery for a managed agent that did not write its completion report. Evidence gates still run afterward. */
  confirmPhaseComplete(id: string, expectedActionId: string): Promise<ChangeSession> {
    return this.lockedFor(id, async () => {
      const session = this.get(id);
      if (isChangeless(session) || session.inPlace || session.adopted) throw new SessionError(409, "phase completion can only be confirmed for a managed worktree session");
      if (!session.managedActionId || session.managedActionId !== expectedActionId) throw new SessionError(409, "the managed action changed; refresh before confirming completion");
      if (!["draft", "implement", "fastForward", "archive"].includes(session.action)) throw new SessionError(409, "this session action has no lifecycle checkpoint");
      if (session.state !== "running" || !this.live.get(id)?.proc) throw new SessionError(409, "only a currently running managed action can be confirmed");
      session.phaseCompletionConfirmedRevision = session.phaseCompletionConfirmedActionId === session.managedActionId
        ? (session.phaseCompletionConfirmedRevision ?? 1) + 1
        : 1;
      session.phaseCompletionConfirmedActionId = session.managedActionId;
      await this.touch(session);
      this.deps.triggerScan?.();
      return session;
    });
  }

  /** User-authored override for publishing an archived checkpoint while task markers remain unresolved. */
  acceptUnresolvedArchive(id: string, expectedActionId: string): Promise<ChangeSession> {
    return this.lockedFor(id, async () => {
      const session = this.get(id);
      if (isChangeless(session) || session.inPlace || session.adopted || session.action !== "archive") throw new SessionError(409, "unresolved-task acceptance is only available for a managed Archive session");
      if (!session.managedActionId || session.managedActionId !== expectedActionId) throw new SessionError(409, "the managed action changed; refresh before accepting the archive");
      const completion = this.managedCompletion(id);
      if (session.state === "running" ? !completion : session.state !== "exited" || session.exitCode !== 0) throw new SessionError(409, "the current Archive action has not completed");
      const change = this.deps.getSnapshot().repos.find((repo) => repo.id === session.repoId)?.changes.find((entry) => entry.name === session.change);
      if (!change?.archived) throw new SessionError(409, "the change has not been archived in the current snapshot");
      const archivePath = join(session.worktreePath, "openspec/changes/archive", `${change.archived}-${session.change}`);
      const archiveInfo = await lstat(archivePath).catch(() => undefined);
      if (!archiveInfo?.isDirectory() || archiveInfo.isSymbolicLink()) throw new SessionError(409, "the archived change directory cannot be verified");
      const activeInfo = await lstat(join(session.worktreePath, "openspec/changes", session.change)).catch(() => undefined);
      if (activeInfo) throw new SessionError(409, "the active change directory still exists");
      const { summary } = await this.sessionTasks(session);
      if (!summary.verified || summary.truncated || summary.total < 1 || summary.done >= summary.total) throw new SessionError(409, "the archived task file is missing, unreadable, complete, or cannot prove unresolved tasks");
      session.unresolvedArchiveAcceptedActionId = expectedActionId;
      await this.touch(session);
      this.deps.triggerScan?.();
      return session;
    });
  }

  /**
   * `pullRequests` is the repository's cached pull-request list as the server holds it; only Resolve conflicts
   * (`resolveConflicts: true`) reads it, and nothing in the request can name a branch or a pull request instead.
   */
  open(input: { repoId?: unknown; change?: unknown; action?: unknown; carryOver?: unknown; removeDuplicate?: unknown; resolveConflicts?: unknown; endProposal?: unknown; consoleMode?: unknown; consoleId?: unknown; sourceSessionId?: unknown; confirmEndRunning?: unknown; retryHandoffId?: unknown }, pullRequests?: RepoPullRequests): Promise<StartResult> {
    if (input.retryHandoffId !== undefined) {
      if (typeof input.retryHandoffId !== "string" || !input.retryHandoffId) {
        return Promise.reject(new SessionError(400, "retryHandoffId must be a non-empty string"));
      }
      const existing = this.handoffsMap.get(input.retryHandoffId);
      if (!existing) return Promise.reject(new SessionError(404, "unknown phase handoff"));
      return this.withChangeLock(existing.repoId, existing.change, () => this.openNow({ ...input, repoId: existing.repoId, change: existing.change, action: existing.action }, pullRequests));
    }
    // Taken before anything is awaited; every check runs inside it, so a second open finds the session the first started.
    return this.withChangeLock(input.repoId, input.change, () => this.openNow(input, pullRequests));
  }

  /**
   * Runs `run` once every start or worktree removal of the same change that began earlier has settled (D3). Not
   * re-entrant: what runs inside calls the `…Now` variants. A rejection releases the lock like a result.
   */
  private withChangeLock<T>(repoId: unknown, change: unknown, run: () => Promise<T>): Promise<T> {
    const key = `${String(repoId)}\0${String(change)}`;
    const result = (this.changeLocks.get(key) ?? Promise.resolve()).then(run, run);
    const tail = result.catch(() => undefined);
    this.changeLocks.set(key, tail);
    void tail.then(() => this.changeLocks.get(key) === tail && this.changeLocks.delete(key));
    return result;
  }

  /** `run` under the change lock of session `id` when it is a change session; any other kind runs as it is. */
  private lockedFor<T>(id: string, run: () => Promise<T>): Promise<T> {
    const session = this.sessions.get(id);
    return session && !isChangeless(session) ? this.withChangeLock(session.repoId, session.change, run) : run();
  }

  private async openNow(input: { repoId?: unknown; change?: unknown; action?: unknown; carryOver?: unknown; removeDuplicate?: unknown; resolveConflicts?: unknown; endProposal?: unknown; consoleMode?: unknown; consoleId?: unknown; sourceSessionId?: unknown; confirmEndRunning?: unknown; retryHandoffId?: unknown }, pullRequests?: RepoPullRequests, followupPrompt?: string): Promise<StartResult> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    let retryHandoff: PhaseHandoff | undefined;
    if (input.retryHandoffId !== undefined) {
      if (typeof input.retryHandoffId !== "string" || !input.retryHandoffId) throw new SessionError(400, "retryHandoffId must be a non-empty string");
      retryHandoff = this.handoffsMap.get(input.retryHandoffId);
      if (!retryHandoff) throw new SessionError(404, "unknown phase handoff");
      if (retryHandoff.state !== "failed") throw new SessionError(409, "this phase handoff is already in progress");
    }
    const rawRepoId = retryHandoff?.repoId ?? input.repoId;
    const rawChange = retryHandoff?.change ?? input.change;
    const rawAction = retryHandoff?.action ?? input.action;
    if (typeof rawChange !== "string" || !CHANGE_NAME.test(rawChange)) throw new SessionError(400, "invalid change name");
    if (input.resolveConflicts === true) return this.openToResolve(rawRepoId, rawChange, pullRequests);
    if (!SESSION_ACTIONS.includes(rawAction as SessionAction)) throw new SessionError(400, "unknown action");
    const change = rawChange;
    const action = rawAction as SessionAction;
    // Carry-over is an archive session with a prompt of its own (stale-changes spec); nothing else carries anything over.
    const carryOver = input.carryOver === true;
    if (carryOver && action !== "archive") throw new SessionError(400, "only an archive session can carry an archive over");
    // So is removing a duplicate after archive: the archive's missing half, a deletion under openspec/.
    const removeDuplicate = input.removeDuplicate === true;
    if (removeDuplicate && action !== "archive") throw new SessionError(400, "only an archive session can remove a duplicate after archive");
    if (removeDuplicate && carryOver) throw new SessionError(400, "carry over and remove duplicate are separate sessions");
    // Ending the proposal session first is only ever asked for explicitly, and only for the steps that follow a proposal.
    if (input.endProposal !== undefined && typeof input.endProposal !== "boolean") throw new SessionError(400, "endProposal must be a boolean");
    const endProposal = input.endProposal === true;
    if (endProposal && !ENDS_PROPOSAL.includes(action)) throw new SessionError(400, `"${action}" does not end the proposal session`);
    if (input.confirmEndRunning !== undefined && typeof input.confirmEndRunning !== "boolean") throw new SessionError(400, "confirmEndRunning must be a boolean");
    const confirmEndRunning = input.confirmEndRunning === true;
    if (input.consoleMode !== undefined && input.consoleMode !== "continue" && input.consoleMode !== "fresh") {
      throw new SessionError(400, 'consoleMode must be "continue" or "fresh"');
    }
    if (input.consoleId !== undefined && (typeof input.consoleId !== "string" || !input.consoleId.trim())) {
      throw new SessionError(400, "consoleId must be a non-empty string");
    }
    if (input.sourceSessionId !== undefined && (typeof input.sourceSessionId !== "string" || !input.sourceSessionId.trim())) {
      throw new SessionError(400, "sourceSessionId must be a non-empty string");
    }
    const requestedConsoleMode = retryHandoff?.consoleMode ?? (input.consoleMode as ConsoleHandoffMode | undefined);
    const requestedConsoleId = retryHandoff?.consoleId ?? (input.consoleId as string | undefined);
    const requestedSourceSessionId = retryHandoff?.sourceSessionId ?? (input.sourceSessionId as string | undefined);
    const explicitHandoff = requestedConsoleMode !== undefined || retryHandoff !== undefined || confirmEndRunning;

    const repo = config.repos.find((r) => r.id === rawRepoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repo.enabled) throw new SessionError(409, "the repository is not tracked");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    const scanned = this.deps.getSnapshot().repos.find((r) => r.id === repo.id);
    if (!scanned?.ok) throw new SessionError(409, "the repository's last scan failed");
    if (isCleaningUp(repo.id)) throw new SessionError(409, "a cleanup of this repository is running");
    if (isDismissing(repo.id, change)) throw new SessionError(409, "this change is being dismissed");
    // A duplicate is usually shown as its archived card; it is the one card that may start a session.
    const snapshot = removeDuplicate ? scanned.changes.find((c) => c.name === change && c.duplicate) : scanned.changes.find((c) => c.name === change && !c.archived);
    if (removeDuplicate && !snapshot) throw new SessionError(409, "the last scan found no duplicate of this change next to its archive");
    if (!snapshot) throw new SessionError(404, "unknown change");
    // The archive directory and the differing paths come from this server's own scan, never from the request.
    const duplicate = removeDuplicate ? snapshot.duplicate : undefined;
    // The commit and branch come from this server's own scan, never from the request.
    const stranded = carryOver ? snapshot.strandedArchive : undefined;
    if (carryOver && !stranded) throw new SessionError(409, "the last scan found no archive of this change stranded on a branch");
    // Fast-forward implements too, so a blocked change is refused with the same named reason as Implement.
    const heldBack = action === "implement" ? blockedReason(snapshot) : action === "fastForward" ? blockedReason(snapshot, "Fast-forward") : action === "draft" && !stranded ? pastDraftingReason(snapshot) : undefined;
    if (heldBack) throw new SessionError(400, heldBack);
    // A stranded archive exists whatever the change's stage on the main checkout; that is the whole point of carrying it over.
    if (!followupPrompt && !stranded && !duplicate && !availableActions(snapshot).includes(action)) throw new SessionError(400, `"${action}" is not available for this change in its current stage`);

    // A tracked folder without git is a supported repository, it just cannot be isolated: the agent runs in the folder
    // itself. So does a git repository with no commit yet, which has nothing to branch a worktree from. Decided from the
    // scan, never by letting a git command fail — see the agent-sessions spec.
    const inPlace = scanned.isGit === false || scanned.noCommit === true;
    const allChangeSessions = changeSessions(this.list()).filter((s) => s.repoId === repo.id && s.change === change);
    const runningSession = allChangeSessions.find((s) => s.state === "running");

    const layout = frameworkById(scanned.framework)?.layout;
    const originalArchiveBranch = sessionBranch("archive", change);
    const duplicateBranch = duplicate?.archiveBranch || duplicate?.removeDuplicateBranch ? `chore/remove-duplicate-${change}` : originalArchiveBranch;
    const duplicateBranchExists = duplicateBranch !== originalArchiveBranch && (
      await hasLocalBranch(repo.path, duplicateBranch) ||
      (await listCheckouts(repo.path)).some((w) => w.branch === duplicateBranch)
    );
    if (duplicate) {
      if (inPlace || !layout) throw new SessionError(409, "a duplicate after archive is removed on a branch of its own");
      if (duplicateBranchExists || duplicate.removeDuplicateBranch) throw new SessionError(409, `the remove-duplicate branch ${duplicateBranch} already exists; Clean up leftovers… removes it once it is merged`);
    }

    const proposal = action === "draft" && !inPlace;
    const targetBranch = inPlace ? undefined : (duplicate ? duplicateBranch : sessionBranch(action, change, { proposal }));
    const runningDifferent = Boolean(
      !inPlace &&
      runningSession &&
      !runningSession.inPlace &&
      action !== "custom" &&
      targetBranch &&
      runningSession.branch !== targetBranch,
    );

    if (action === "archive" && !stranded && !duplicate) {
      await this.checkArchiveDelivery(repo.path, snapshot, undefined, !inPlace, runningDifferent ? runningSession?.branch : undefined);
    }

    // One open session per change, whatever the action: a change never has two consoles.
    // Outside an explicit cross-worktree handoff, existing direct/idempotent opening rules stay intact.
    if (duplicate && runningSession) {
      throw new SessionError(409, "a session for this change is running; end it first");
    }
    if (!explicitHandoff && !endProposal) {
      const existing = action === "custom"
        ? runningSession
        : receivingSession(allChangeSessions, repo.id, change, action);
      if (existing) return { ...existing, autoMerge: false };
    } else if (runningSession && !runningDifferent) {
      // Same worktree (or in-place / custom): never spawn a second agent in the same worktree.
      return { ...runningSession, autoMerge: false };
    }

    if (runningDifferent && runningSession) {
      if (isProposalSession(runningSession)) {
        if (!endProposal && !confirmEndRunning) {
          throw new SessionError(409, `the proposal of ${change} is being drafted on ${runningSession.branch} in a running session; end it first, or start "${action}" from its console`);
        }
      } else if (!confirmEndRunning) {
        throw new SessionError(409, `a session for ${change} is running on ${runningSession.branch}; confirm ending it before starting "${action}"`);
      }
    }

    // In place the change session would share the folder with the project's console or another change: one agent per folder.
    if (inPlace) {
      if (this.runningInFolder(repo.path).some(isProjectConsole)) throw new SessionError(409, "the project's console is running in this folder; end it first");
      this.refuseOtherAgentInFolder(repo.path);
    }

    const agent = agentFor(config, repo, change);
    const fixedPrompt = () =>
      stranded ? carryOverPrompt(change, stranded, scanned.defaultBranch) : duplicate && layout ? removeDuplicatePrompt(change, duplicate, layout, scanned.defaultBranch) : undefined;
    const draftModel = action === "draft" && agent ? resolveModel(config, agent, "draft") : undefined;
    const implementModel = action === "draft" && agent ? resolveModel(config, agent, "implement") : undefined;
    const implementModelCandidates = draftModel && implementModel && draftModel !== implementModel ? { draft: draftModel, implement: implementModel } : undefined;
    let prompt = followupPrompt ?? fixedPrompt() ?? (agent ? openingPrompt(agent, action, change, { implementModelCandidates }) : undefined);

    const isZeroTokenArchive =
      action === "archive" &&
      !stranded &&
      !duplicate &&
      !inPlace &&
      snapshot.stage === "done" &&
      snapshot.subState === "complete" &&
      snapshot.specsSynced !== false;

    const isZeroTokenDuplicate =
      action === "archive" &&
      !stranded &&
      !!duplicate &&
      duplicate.differingCount === 0 &&
      !inPlace;

    const isCarryOverCandidate =
      action === "archive" &&
      !!stranded &&
      !inPlace;

    const requireAgent = () => {
      if (!agent) throw new SessionError(503, "no agent is configured");
      if (action !== "custom" && !prompt) throw new SessionError(400, `${agent.name} has no "${action}" prompt configured`);
      if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);
    };

    if (!isZeroTokenArchive && !isZeroTokenDuplicate && !isCarryOverCandidate) {
      requireAgent();
    }

    // Resolve console membership and source execution before preparing the destination.
    const explicitSource = requestedSourceSessionId
      ? allChangeSessions.find((s) => s.id === requestedSourceSessionId)
      : undefined;
    if (requestedSourceSessionId && !explicitSource && !retryHandoff) {
      throw new SessionError(404, "unknown source session for this change");
    }
    const consoleSource = requestedConsoleId
      ? allChangeSessions.find((s) => sessionConsoleId(s) === requestedConsoleId)
      : undefined;
    const sourceSession = explicitSource
      ?? (runningDifferent ? runningSession : undefined)
      ?? consoleSource
      ?? (requestedConsoleMode === "continue" ? allChangeSessions[0] : undefined);

    const consoleMode: ConsoleHandoffMode = requestedConsoleMode ?? (endProposal && sourceSession ? "continue" : "fresh");
    const sessionId = randomUUID();
    const consoleId = consoleMode === "continue" && sourceSession
      ? (requestedConsoleId ?? sessionConsoleId(sourceSession))
      : sessionId;
    const consoleSequence = consoleMode === "continue" && sourceSession
      ? nextConsoleSequence(allChangeSessions, consoleId)
      : 1;
    const continuedFromSessionId = consoleMode === "continue" && sourceSession ? sourceSession.id : undefined;

    const now = new Date().toISOString();
    const destWorktreePath = retryHandoff?.destinationWorktreePath ?? (
      inPlace ? repo.path : join(worktreesDir(), repo.id, worktreeName(action, change, { proposal, removeDuplicate: duplicateBranch !== originalArchiveBranch }))
    );
    const destBranch = retryHandoff?.destinationBranch ?? targetBranch;
    const isHandoff = Boolean(!inPlace && destBranch && (explicitHandoff || runningDifferent || retryHandoff));

    let handoff: PhaseHandoff | undefined;
    if (isHandoff && destBranch) {
      handoff = retryHandoff
        ? { ...retryHandoff, state: "preparing", error: undefined, updatedAt: now }
        : {
            id: randomUUID(),
            repoId: repo.id,
            change,
            action,
            consoleMode,
            consoleId,
            ...(sourceSession ? { sourceSessionId: sourceSession.id, sourceBranch: sourceSession.branch } : {}),
            destinationBranch: destBranch,
            destinationWorktreePath: destWorktreePath,
            state: "preparing",
            createdAt: now,
            updatedAt: now,
          };
      this.handoffsMap.set(handoff.id, handoff);
      await this.saveHandoffs();
    }

    const failHandoffBeforeStop = async () => {
      if (!handoff) return;
      if (retryHandoff) {
        handoff.state = "failed";
        handoff.updatedAt = new Date().toISOString();
        await this.saveHandoffs();
      } else {
        this.handoffsMap.delete(handoff.id);
        await this.saveHandoffs();
      }
    };

    const failHandoffAfterStop = async (message: string) => {
      if (!handoff) return;
      handoff.state = "failed";
      handoff.error = message;
      handoff.updatedAt = new Date().toISOString();
      await this.saveHandoffs();
    };

    const session: ChangeSession = {
      id: sessionId,
      repoId: repo.id,
      change,
      action,
      consoleId,
      consoleSequence,
      ...(continuedFromSessionId ? { continuedFromSessionId } : {}),
      managedActionId: randomUUID(),
      ...(followupPrompt ? { autoShipSuppressed: true } : {}),
      agentId: agent?.id ?? "server",
      agentName: agent?.name ?? "Server",
      ...(agent ? { permissionProfile: resolvePermissionPolicy(config, repo.id, change).profile } : {}),
      state: "running",
      worktreePath: destWorktreePath,
      ...(inPlace ? { inPlace: true } : { branch: destBranch }),
      createdAt: now,
      updatedAt: now,
      resumable: agent?.resumeCommand !== undefined,
    };

    // Prepare and validate the destination worktree BEFORE stopping any running agent so failures never disturb it.
    let preparedZeroToken: "archive" | "duplicate" | "carryOver" | undefined;
    let launch: Launch | undefined;
    let autoMerge = false;
    let createdDestWorktree = false;
    try {
      if (!inPlace) {
        const branch = session.branch as string;
        try {
          // The change's branch is often already checked out in the worktree where the change was started; git would
          // refuse a second one, so the session works there. Archiving always gets a worktree and branch of its own.
          const elsewhere = action === "archive" || retryHandoff ? undefined : await linkedWorktreeOf(repo.path, branch);
          if (elsewhere && elsewhere !== session.worktreePath) {
            session.worktreePath = elsewhere;
            session.adopted = true;
            if (handoff) handoff.destinationWorktreePath = elsewhere;
          } else {
            // Implementation builds on a proposal that has not merged yet, never on its branch (D4).
            const startPoint = action === "implement" || action === "validate" ? await implementStartPoint(repo.path, change, proposalBranch(change)) : undefined;
            const ensured = await ensureWorktree(repo.path, session.worktreePath, branch, { startPoint, verify: "branch" });
            createdDestWorktree = ensured.created;
          }

          if (isZeroTokenArchive) {
            preparedZeroToken = "archive";
          } else if (isZeroTokenDuplicate && duplicate) {
            preparedZeroToken = "duplicate";
          } else if (isCarryOverCandidate && stranded) {
            preparedZeroToken = "carryOver";
          } else {
            // The change may live only in some other worktree (on another branch), not in the main checkout. A duplicate is
            // on the default branch the worktree was made from; nothing is copied into it.
            if (!duplicate) await copyChangeIfMissing(snapshot.checkout?.path ?? repo.path, session.worktreePath, change);
          }
        } catch (err) {
          throw new SessionError(err instanceof NoCommitError || err instanceof WorktreeMismatchError ? 409 : 500, err instanceof Error ? err.message : String(err));
        }
      }

      if (!preparedZeroToken) {
        if (scanned.framework === "openspec" && ["draft", "implement", "validate", "archive", "fastForward"].includes(action)) {
          const workflow = await this.checkedOpenSpecWorkflow(session.worktreePath, change, action);
          session.workflowMode = workflow.mode;
          prompt = `${prompt ?? ""} ${workflow.instruction} ${completionReportInstruction(session)}`.trim();
        }
        // Decided once the worktree exists, so a leftover archive branch with code in it is seen (archive-auto-merge-docs D4).
        autoMerge = await this.docsAutoMerge(repo, session, action);
        if (autoMerge) {
          session.autoMergeAskedAt = new Date().toISOString();
        }
        const model = action === "implement" ? snapshot.implementModel ?? resolveModel(config, agent!, action) : resolveModel(config, agent!, action);
        if (action === "custom") {
          launch = await this.permissionLaunch(session, agent!, "", undefined, model, launchWithoutPrompt(agent!, model));
        } else if (!inPlace && consoleMode === "continue" && sourceSession && needsDifferentWorktree(action, sourceSession, change)) {
          const resumed = crossWorktreeResumeLaunch(agent!, sourceSession, prompt!, model);
          if (resumed.resumed) {
            session.conversationId = resumed.conversationId;
            session.conversationIdProfile = agent!.id;
            session.conversationResume = { status: "resumed", sourceSessionId: sourceSession.id };
            launch = await this.permissionLaunch(session, agent!, prompt!, undefined, model, undefined, undefined, resumed.launch);
          } else {
            const newConversationId = assignsConversationId(agent!) ? randomUUID() : undefined;
            if (newConversationId) {
              session.conversationId = newConversationId;
              session.conversationIdProfile = agent!.id;
            }
            session.conversationResume = { status: "fresh", sourceSessionId: sourceSession.id, reason: resumed.reason };
            launch = await this.permissionLaunch(session, agent!, prompt!, undefined, model, undefined, newConversationId);
          }
        } else {
          const newConversationId = agent && assignsConversationId(agent) ? randomUUID() : undefined;
          if (newConversationId) {
            session.conversationId = newConversationId;
            session.conversationIdProfile = agent!.id;
          }
          launch = await this.permissionLaunch(session, agent!, prompt!, undefined, model, undefined, newConversationId);
        }
      }
    } catch (err) {
      await failHandoffBeforeStop();
      throw err;
    }

    // Destination is prepared and validated. Stop the running source execution only now, preserving its worktree and branch.
    let sourceStopped = false;
    const sourceToStop = runningDifferent ? runningSession : (endProposal ? runningProposalSession(allChangeSessions, repo.id, change) : undefined);
    if (sourceToStop) {
      if (handoff) {
        handoff.state = "stopping-source";
        handoff.updatedAt = new Date().toISOString();
        await this.saveHandoffs();
      }
      this.handingOffSourceIds.add(sourceToStop.id);
      try {
        await this.close(sourceToStop.id);
      } finally {
        this.handingOffSourceIds.delete(sourceToStop.id);
      }
      if (this.get(sourceToStop.id).state === "running") {
        if (createdDestWorktree && !retryHandoff && !session.adopted) {
          await removeWorktree(repo.path, session.worktreePath).catch(() => undefined);
        }
        await failHandoffBeforeStop();
        if (isProposalSession(sourceToStop)) {
          throw new SessionError(409, `the proposal session on ${sourceToStop.branch} did not end; nothing was started`);
        }
        throw new SessionError(409, `the session on ${sourceToStop.branch} did not end; nothing was started`);
      }
      sourceStopped = true;
    }

    if (handoff) {
      handoff.state = "launching";
      handoff.updatedAt = new Date().toISOString();
      await this.saveHandoffs();
    }

    // Server-only Archive / duplicate removal / clean carry-over execute without starting an agent.
    if (preparedZeroToken) {
      const branch = session.branch as string;
      try {
        if (preparedZeroToken === "archive") {
          await copyChangeIfMissing(snapshot.checkout?.path ?? repo.path, session.worktreePath, change);
          await assertDirectoryNoSymlinks(session.worktreePath, `openspec/changes/${change}`);

          const today = new Date().toISOString().slice(0, 10);
          const archiveDir = `${today}-${change}`;
          const archiveTarget = join(session.worktreePath, "openspec/changes/archive", archiveDir);
          await mkdir(join(session.worktreePath, "openspec/changes/archive"), { recursive: true });
          await rename(join(session.worktreePath, "openspec/changes", change), archiveTarget);

          await recordBranchInWorktree(session.worktreePath, change, "archive-branch", branch, { archiveDirName: archiveDir });

          autoMerge = await this.docsAutoMerge(repo, session, action);
          if (autoMerge) session.autoMergeAskedAt = new Date().toISOString();

          this.sessions.set(session.id, session);
          await this.store.saveMeta(session);

          await this.shipNow(session.id, undefined, true);

          session.state = "exited";
          session.exitCode = 0;
          session.updatedAt = new Date().toISOString();
          await this.store.saveMeta(session);
          this.report(session, { kind: "session-ended", exitCode: 0 });
          await this.clearHandoffsFor(repo.id, change, action);
          for (const removed of await this.store.prune(this.list(), undefined, this.protectedSessionIds())) this.sessions.delete(removed);
          return { ...session, autoMerge, shipped: true };
        }

        if (preparedZeroToken === "duplicate" && duplicate) {
          await assertDirectoryNoSymlinks(session.worktreePath, `openspec/changes/${change}`);
          await rm(join(session.worktreePath, "openspec/changes", change), { recursive: true, force: true });

          await recordBranchInWorktree(session.worktreePath, change, "archive-branch", branch, { archiveDirName: duplicate.archive });

          autoMerge = await this.docsAutoMerge(repo, session, action);
          if (autoMerge) session.autoMergeAskedAt = new Date().toISOString();

          this.sessions.set(session.id, session);
          await this.store.saveMeta(session);

          await this.shipNow(session.id, undefined, true);

          session.state = "exited";
          session.exitCode = 0;
          session.updatedAt = new Date().toISOString();
          await this.store.saveMeta(session);
          this.report(session, { kind: "session-ended", exitCode: 0 });
          await this.clearHandoffsFor(repo.id, change, action);
          for (const removed of await this.store.prune(this.list(), undefined, this.protectedSessionIds())) this.sessions.delete(removed);
          return { ...session, autoMerge, shipped: true };
        }

        if (preparedZeroToken === "carryOver" && stranded) {
          const cherryPickRes = await cherryPickWorktreeCommit(session.worktreePath, stranded.commit);
          if (cherryPickRes.ok) {
            const base = await baseRef(repo.path);
            const onlyDocs = await shipsOnlyOpenSpec(session.worktreePath, base);
            if (onlyDocs) {
              await recordBranchInWorktree(session.worktreePath, change, "archive-branch", branch);

              autoMerge = await this.docsAutoMerge(repo, session, action);
              if (autoMerge) session.autoMergeAskedAt = new Date().toISOString();

              this.sessions.set(session.id, session);
              await this.store.saveMeta(session);

              await this.shipNow(session.id, undefined, true);

              session.state = "exited";
              session.exitCode = 0;
              session.updatedAt = new Date().toISOString();
              await this.store.saveMeta(session);
              this.report(session, { kind: "session-ended", exitCode: 0 });
              await this.clearHandoffsFor(repo.id, change, action);
              for (const removed of await this.store.prune(this.list(), undefined, this.protectedSessionIds())) this.sessions.delete(removed);
              return { ...session, autoMerge, shipped: true };
            }
          } else {
            await abortWorktreeCherryPick(session.worktreePath);
          }
          requireAgent();
          await copyChangeIfMissing(snapshot.checkout?.path ?? repo.path, session.worktreePath, change);
          if (scanned.framework === "openspec") {
            const workflow = await this.checkedOpenSpecWorkflow(session.worktreePath, change, action);
            session.workflowMode = workflow.mode;
            prompt = `${prompt ?? ""} ${workflow.instruction} ${completionReportInstruction(session)}`.trim();
          }
          autoMerge = await this.docsAutoMerge(repo, session, action);
          if (autoMerge) session.autoMergeAskedAt = new Date().toISOString();
          const model = resolveModel(config, agent!, action);
          launch = await this.permissionLaunch(session, agent!, prompt!, undefined, model);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (handoff && (sourceStopped || retryHandoff)) {
          await failHandoffAfterStop(message);
          throw new SessionError(err instanceof SessionError ? err.status : 500, message, handoff);
        }
        await failHandoffBeforeStop();
        throw err instanceof SessionError ? err : new SessionError(500, message);
      }
    }

    this.sessions.set(session.id, session);
    await this.store.saveMeta(session);
    this.start(session, launch!.argv, agentEnv(agent!, process.env), launch!.typed);
    if (session.state === "failed" && handoff && (sourceStopped || retryHandoff || isHandoff)) {
      this.sessions.delete(session.id);
      this.live.delete(session.id);
      await this.store.delete(session.id).catch(() => undefined);
      const message = session.error ?? "could not start the agent";
      await failHandoffAfterStop(message);
      throw new SessionError(500, message, handoff);
    }
    if (session.state === "running") {
      this.report(session, { kind: "session-started", action, agentName: session.agentName });
      await this.clearHandoffsFor(repo.id, change, action);
    }
    for (const removed of await this.store.prune(this.list(), undefined, this.protectedSessionIds())) this.sessions.delete(removed);
    return { ...session, autoMerge };
  }

  /**
   * A running proposal session keeps every other session of its change out (one-console-per-change D1). With the explicit
   * ask it is ended as End session ends it — its worktree and branch kept whatever their state, because its pull request
   * may still be open and its worktree is what the merge checks read (D2) — and the new session opens once it has ended.
   */
  private async endProposalFirst(repoId: string, change: string, action: SessionAction, endProposal: boolean): Promise<void> {
    const proposal = runningProposalSession(changeSessions(this.list()), repoId, change);
    if (!proposal) return;
    if (!endProposal) throw new SessionError(409, `the proposal of ${change} is being drafted on ${proposal.branch} in a running session; end it first, or start "${action}" from its console`);
    await this.close(proposal.id);
    if (this.get(proposal.id).state === "running") throw new SessionError(409, `the proposal session on ${proposal.branch} did not end; nothing was started`);
  }

  /**
   * The record instruction of the repository's framework for a session doing `action` on `change`: the archive branch's
   * for an archive session, the implementation branch's for every other (agent-sessions: "An agent asked to open a pull
   * request is asked to record its branch"). Decided here from the session, never from the request or the agent's output.
   */
  private recordInstruction(repoId: string, change: string, action: SessionAction): string | undefined {
    const scanned = this.deps.getSnapshot().repos.find((r) => r.id === repoId);
    return frameworkById(scanned?.framework)?.recordInstruction?.({ change, archive: action === "archive" });
  }

  private async checkedOpenSpecWorkflow(root: string, change: string, action: SessionAction): Promise<WorkflowResolution> {
    try {
      const actions: OpenSpecAction[] = action === "fastForward" ? ["draft", "implement"] : [action as OpenSpecAction];
      const resolved = await Promise.all(actions.map((workflowAction) => resolveOpenSpecWorkflow({ root, change, action: workflowAction, command: this.deps.workflowCommand })));
      return {
        mode: resolved.some((workflow) => workflow.mode === "cli") ? "cli" : "skill",
        instruction: resolved.map((workflow) => workflow.instruction).join(" "),
        diagnostic: resolved.map((workflow) => workflow.diagnostic).join("; "),
        ...(resolved.length === 1 && resolved[0]?.workflowPath ? { workflowPath: resolved[0].workflowPath } : {}),
      };
    } catch (error) {
      if (error instanceof WorkflowUnavailableError) throw new SessionError(503, error.message);
      throw error;
    }
  }

  /**
   * Whether a Draft proposal checkpoint may merge under the standard proposal policy, or an Archive checkpoint under
   * the optional documentation policy. Proposals are independent of `autoMergeDocs`; archive delivery is not.
   */
  private async docsAutoMerge(repo: RepoConfig, session: ChangeSession, action: SessionAction): Promise<boolean> {
    if (action === "draft" ? !isProposalSession(session) : action !== "archive") return false;
    if (session.inPlace || (action !== "draft" && repo.agent?.autoMergeDocs !== true)) return false;
    return shipsOnlyOpenSpec(session.worktreePath, await baseRef(repo.path), { allowEmpty: true });
  }

  /**
   * The main console: the console agent (the profile chosen for it, else the default), without a prompt, in the console
   * folder — no repository, no change, no worktree, no git. One at a time: while one runs, it is returned instead of
   * starting another.
   */
  async openConsole(): Promise<{ session: ConsoleSession; created: boolean }> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const running = this.list().find((s): s is ConsoleSession => isConsole(s) && s.state === "running");
    if (running) return { session: running, created: false };
    const agent = consoleAgentOf(config);
    if (!agent) throw new SessionError(503, "no agent is configured");
    if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);
    let prepared: ReturnType<typeof prepareConsoleFolder>;
    try {
      prepared = prepareConsoleFolder(config);
    } catch (err) {
      throw new SessionError(409, `the console folder could not be created: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (prepared.problem) throw new SessionError(409, prepared.problem);
    this.refuseConsoleFolderShared(prepared.folder.path);
    const now = new Date().toISOString();
    const session: ConsoleSession = {
      id: randomUUID(),
      console: true,
      agentId: agent.id,
      agentName: agent.name,
      state: "running",
      worktreePath: prepared.folder.path,
      createdAt: now,
      updatedAt: now,
      resumable: agent.resumeCommand !== undefined,
    };
    this.sessions.set(session.id, session);
    await this.store.saveMeta(session);
    this.start(session, launchWithoutPrompt(agent, resolveModel(config, agent)), agentEnv(agent, process.env));
    for (const removed of await this.store.prune(this.list())) this.sessions.delete(removed);
    return { session, created: true };
  }

  /**
   * Setting a repository up for OpenSpec: the default agent with the `integrate` prompt, **in place** in the
   * repository's main checkout — no worktree, no branch and no git command, because the marker the agent writes has to
   * land where discovery looks for it. Whether the folder may be integrated at all is decided before this is called
   * (`integration.ts`); here it is only ever one at a time per folder.
   */
  async openIntegration(folder: string): Promise<{ session: IntegrationSession; created: boolean }> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const running = this.list().find((s): s is IntegrationSession => isIntegration(s) && s.folder === folder && OPEN_SESSION_STATES.includes(s.state));
    if (running) return { session: running, created: false };
    this.refuseAgentInOrBelow(folder);
    const agent = defaultAgentOf(config);
    if (!agent) throw new SessionError(503, "no agent is configured");
    const launch = checkedLaunch(agent, integratePrompt(agent), undefined, resolveModel(config, agent));
    if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);
    const now = new Date().toISOString();
    const session: IntegrationSession = {
      id: randomUUID(),
      integration: true,
      folder,
      agentId: agent.id,
      agentName: agent.name,
      state: "running",
      worktreePath: folder,
      inPlace: true,
      createdAt: now,
      updatedAt: now,
      resumable: agent.resumeCommand !== undefined,
    };
    this.sessions.set(session.id, session);
    await this.store.saveMeta(session);
    this.start(session, launch.argv, agentEnv(agent, process.env), launch.typed);
    for (const removed of await this.store.prune(this.list())) this.sessions.delete(removed);
    return { session, created: true };
  }

  /**
   * A project's console: the project's agent, without a prompt, **in place** in the tracked folder — for a git
   * repository its main checkout — with no worktree, no branch and no git command (project-console spec). One per
   * project: a running one is returned, and so is a running integration session in the folder, which is the agent
   * that set the project up. Not refused for a failed scan: the console is where a broken repository gets repaired.
   */
  async openProjectConsole(repoId: string): Promise<{ session: ProjectConsoleLike; created: boolean }> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const repo = config.repos.find((r) => r.id === repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repo.enabled) throw new SessionError(409, "the repository is not tracked");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    await this.checkProjectFolder(repo.path);
    const folder = canonicalPath(repo.path);
    const running = projectConsoleSessions(this.list(), { id: repo.id, path: folder }).find((s) => OPEN_SESSION_STATES.includes(s.state));
    if (running) return { session: running, created: false };
    this.refuseOtherAgentInFolder(folder);
    const agent = agentFor(config, repo);
    if (!agent) throw new SessionError(503, "no agent is configured");
    if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);
    const now = new Date().toISOString();
    const session: ProjectConsoleSession = {
      id: randomUUID(),
      projectConsole: true,
      repoId: repo.id,
      folder,
      agentId: agent.id,
      agentName: agent.name,
      state: "running",
      worktreePath: folder,
      inPlace: true,
      createdAt: now,
      updatedAt: now,
      resumable: agent.resumeCommand !== undefined,
    };
    this.sessions.set(session.id, session);
    await this.store.saveMeta(session);
    const policy = resolvePermissionPolicy(config, repo.id);
    const permissionArgs = permissionAdapters.resolve(agent.id).preview(agent, policy).args;
    this.start(session, withPermissionArgs(agent, launchWithoutPrompt(agent, resolveModel(config, agent)), permissionArgs), agentEnv(agent, process.env));
    for (const removed of await this.store.prune(this.list())) this.sessions.delete(removed);
    return { session, created: true };
  }

  /** Running sessions whose working directory is `folder`, compared as canonical paths. */
  private runningInFolder(folder: string): Session[] {
    const path = canonicalPath(folder);
    return this.list().filter((s) => s.state === "running" && canonicalPath(s.worktreePath) === path);
  }

  /**
   * The console never shares its folder (harden-session-lifecycle D7): refused while another agent runs in it, or an
   * integration runs in a folder that is or holds it — once that succeeds, the console would sit in a tracked repository.
   */
  private refuseConsoleFolderShared(folder: string, except?: string): void {
    const path = canonicalPath(folder);
    const other = this.list().find((s) => s.id !== except && s.state === "running" && !isConsole(s) && (canonicalPath(s.worktreePath) === path || (isIntegration(s) && within(path, canonicalPath(s.worktreePath)))));
    if (other) throw new SessionError(409, `${describeSession(other)} is running in the console folder; end it first`);
  }

  /** Integrate never shares a folder (D7): refused while any other session runs in `folder` or a folder inside it. */
  private refuseAgentInOrBelow(folder: string, except?: string): void {
    const path = canonicalPath(folder);
    const other = this.list().find((s) => s.id !== except && s.state === "running" && within(canonicalPath(s.worktreePath), path));
    if (!other) return;
    const where = canonicalPath(other.worktreePath) === path ? "in this folder" : `in ${other.worktreePath}, inside this folder`;
    throw new SessionError(409, `${describeSession(other)} is running ${where}; end it first`);
  }

  /** One agent per folder: an in-place change session (a folder without git, a repository with no commit) keeps any other agent out. */
  private refuseOtherAgentInFolder(folder: string, except?: string): void {
    const other = this.runningInFolder(folder).find((s) => s.id !== except);
    if (!other) return;
    if (other.change) throw new SessionError(409, `a session for the change ${other.change} is running in this folder; end it first`);
    throw new SessionError(409, "another session is running in this folder");
  }

  private async checkProjectFolder(path: string): Promise<void> {
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new SessionError(409, `the project folder ${path} does not exist`);
    if (!info.isDirectory()) throw new SessionError(409, `the project folder ${path} is not a directory`);
  }

  /**
   * Every session worktree with what became of its work. Cached briefly (the UI polls) and shared while in flight;
   * anything that changes a worktree's state drops the cache. With the feature off, no git runs at all.
   */
  worktrees(): Promise<SessionWorktree[]> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) return Promise.resolve([]);
    const cached = this.worktreeCache;
    if (cached && Date.now() - cached.at < WORKTREES_TTL_MS) return cached.list;
    const list = listWorktrees(config.repos, changeSessions(this.list()));
    this.worktreeCache = { at: Date.now(), list };
    list.catch(() => {
      if (this.worktreeCache?.list === list) this.worktreeCache = undefined;
    });
    return list;
  }

  /** Real paths (as git lists worktrees) of the worktrees a session is running in; repository cleanup keeps those. */
  async runningWorktreePaths(): Promise<Set<string>> {
    const paths = this.list().filter((s) => s.state === "running").map((s) => realpath(s.worktreePath).catch(() => s.worktreePath));
    return new Set(await Promise.all(paths));
  }

  /** Whether a session for the change is open; dismissing the change waits for it to end. */
  hasOpenSession(repoId: string, change: string): boolean {
    return changeSessions(this.list()).some((s) => s.repoId === repoId && s.change === change && OPEN_SESSION_STATES.includes(s.state));
  }

  forgetWorktrees(): void {
    this.worktreeCache = undefined;
  }

  /** Checks shared by everything that starts an agent again in an existing session's worktree. */
  private async prepareRestart(session: ChangeSession) {
    const { agent, config } = this.prepareAgainAnywhere(session);
    const running = this.runningInFolder(session.worktreePath).find((s) => s.id !== session.id);
    if (running) throw new SessionError(409, isProjectConsole(running) ? "the project's console is running in this folder; end it first" : "another session is running in this worktree");
    // One running session per change: an ended one is not started again beside another (one-console-per-change D4).
    if (session.state !== "running") {
      const other = changeSessions(this.list()).find((s) => s.id !== session.id && s.repoId === session.repoId && s.change === session.change && s.state === "running");
      if (other) throw new SessionError(409, `another session of ${session.change} is running on ${other.branch ?? "its folder"}; end it first`);
    }
    const repo = config.repos.find((r) => r.id === session.repoId);
    if (!repo) throw new SessionError(409, "the repository is no longer configured");
    if (isCleaningUp(repo.id)) throw new SessionError(409, "a cleanup of this repository is running");
    if (isDismissing(repo.id, session.change)) throw new SessionError(409, "this change is being dismissed");
    return { agent, repo };
  }

  /** What starting any session's agent again needs, repository or not. */
  private prepareAgainAnywhere(session: Session) {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const agent = config.agentSessions.agents.find((a) => a.id === session.agentId);
    if (!agent) throw new SessionError(409, "this session's agent is no longer configured");
    return { agent, config };
  }

  /** An integration's folder is the repository itself: nothing to re-create, only that nothing else is running in it. */
  private prepareIntegrationRestart(session: IntegrationSession) {
    const { agent } = this.prepareAgainAnywhere(session);
    this.refuseAgentInOrBelow(session.worktreePath, session.id);
    return { agent };
  }

  /** A project console runs in the tracked folder: nothing to re-create, only that it still exists and nothing else runs there. */
  private async prepareProjectConsoleRestart(session: ProjectConsoleSession) {
    const { agent, config } = this.prepareAgainAnywhere(session);
    const repo = config.repos.find((r) => r.id === session.repoId);
    if (!repo?.enabled) throw new SessionError(409, "the repository is no longer tracked");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    await this.checkProjectFolder(session.worktreePath);
    this.refuseOtherAgentInFolder(session.worktreePath, session.id);
    return { agent };
  }

  /** The console's folder is its own: no worktree to re-create, no git — only that it still is a usable folder. */
  private async prepareConsoleRestart(session: ConsoleSession) {
    const { agent, config } = this.prepareAgainAnywhere(session);
    if (this.list().some((s) => s.id !== session.id && isConsole(s) && s.state === "running")) throw new SessionError(409, "another console is running");
    const problem = consoleFolderProblem(session.worktreePath, config);
    if (problem) throw new SessionError(409, problem);
    this.refuseConsoleFolderShared(session.worktreePath, session.id);
    return { agent };
  }

  private async restart(session: Session, repoPath: string | undefined, argv: string[], env: Record<string, string>, typed?: string): Promise<void> {
    // An in-place session runs in the repository folder, the console in its own: no worktree to re-create, no git to ask.
    if (!isChangeless(session) && !session.inPlace && repoPath !== undefined) {
      const branch = session.branch as string;
      try {
        // An adopted worktree is not ours to re-create: if its owner removed it, the session has nowhere to continue.
        // Its own worktree only has to be the repository's: the agent may have checked out another branch there (D5).
        if (!session.adopted) await ensureWorktree(repoPath, session.worktreePath, branch, { fromRemote: session.pullRequest !== undefined, verify: "repository" });
        else if ((await linkedWorktreeOf(repoPath, branch)) !== session.worktreePath) throw new Error(`the adopted worktree ${session.worktreePath} no longer exists`);
      } catch (err) {
        throw new SessionError(err instanceof NoCommitError || err instanceof UnknownBranchError || err instanceof WorktreeMismatchError ? 409 : 500, err instanceof Error ? err.message : String(err));
      }
    }
    session.state = "running";
    session.exitCode = undefined;
    session.error = undefined;
    await this.touch(session);
    this.start(session, argv, env, typed);
    if (session.state === "running" && !isChangeless(session)) this.report(session, { kind: "session-started", action: session.action, agentName: session.agentName, resumed: true });
  }

  /** Uses only the cached PR list. The agent, never the dashboard, verifies the checks or edits tasks. */
  finishChecks(repoId: string, changeName: string, list?: RepoPullRequests): Promise<PromptResult> {
    return this.withChangeLock(repoId, changeName, async () => {
      if (!CHANGE_NAME.test(changeName)) throw new SessionError(400, "invalid change name");
      const config = this.deps.getConfig();
      const repoConfig = config.repos.find((r) => r.id === repoId);
      if (!config.agentSessions.enabled || !repoConfig || !repoConfig.enabled || !repoAgentEnabled(repoConfig)) throw new SessionError(403, "agent sessions are switched off for this repository");
      const scanned = this.deps.getSnapshot().repos.find((r) => r.id === repoId);
      if (scanned?.isGit === false || scanned?.noCommit) throw new SessionError(409, "Finish checks needs a git worktree with a commit to branch from");
      const change = scanned?.changes.find((c) => c.name === changeName && !c.archived);
      const pr = change && mergedImplementation(change, list ? [list] : []);
      if (!change || !pr || !scanned?.ok || pr.base !== scanned.defaultBranch) throw new SessionError(409, "No linked merged implementation with unresolved tasks is known. Refresh pull requests and scan the project.");
      const title = repoConfig.prTitleConvention === "conventional-commits" ? ` ${CONVENTIONAL_COMMITS_SHIP_SENTENCE}` : "";
      const record = this.recordInstruction(repoId, changeName, "implement");
      const prompt = `Finish checks for ${changeName}, whose cached implementation PR is #${pr.number} (last fetched ${list?.fetchedAt ?? "at an unknown time"}). Verify the current PR and evidence yourself. ${FINISH_CHECKS_PROMPT}${title}${record ? ` ${record}` : ""}`;
      const candidates = changeSessions(this.list()).filter((s) => s.repoId === repoId && s.change === changeName && !isProposalSession(s) && s.action !== "archive" && !s.inPlace);
      const session = candidates.find((s) => s.state === "running") ?? candidates[0];
      if (!session) {
        if (changeSessions(this.list()).some((s) => s.repoId === repoId && s.change === changeName && s.state === "running")) throw new SessionError(409, "a proposal or archive session is running; end it before finishing implementation checks");
        const opened = await this.openNow({ repoId, change: changeName, action: "implement" }, undefined, prompt);
        return { ...opened, submitted: true };
      }
      const { agent, repo } = await this.prepareRestart(session);
      session.autoShipSuppressed = true;
      await this.touch(session);
      if (session.state === "running" && this.live.get(session.id)?.proc) {
        const { submitted } = await this.submit(session.id, typable(prompt));
        return { ...session, submitted };
      }
      const model = resolveModel(this.deps.getConfig(), agent, session.action);
      const launch = await this.permissionLaunch(session, agent, prompt, resumeLaunch(agent, model), model);
      if (!Bun.which(launch.argv[0])) throw new SessionError(503, `${agent.name} was not found (${launch.argv[0]})`);
      await this.restart(session, repo.path, launch.argv, agentEnv(agent, process.env), launch.typed);
      return { ...session, submitted: true };
    });
  }

  private sessionTasks(session: ChangeSession) {
    const scanned = this.deps.getSnapshot().repos.find((r) => r.id === session.repoId);
    return readShipTasks(session.worktreePath, session.change, scanned?.framework);
  }

  private async finishTasksNow(session: ChangeSession): Promise<ShipResult> {
    const { agent, repo } = await this.prepareRestart(session);
    session.autoShipSuppressed = true;
    await this.touch(session);
    let submitted: boolean;
    if (session.state === "running" && this.live.get(session.id)?.proc) {
      ({ submitted } = await this.submit(session.id, typable(FINISH_TASKS_PROMPT)));
    } else {
      const model = resolveModel(this.deps.getConfig(), agent, session.action);
      const launch = await this.permissionLaunch(session, agent, FINISH_TASKS_PROMPT, resumeLaunch(agent, model), model);
      if (!Bun.which(launch.argv[0])) throw new SessionError(503, `${agent.name} was not found (${launch.argv[0]})`);
      await this.restart(session, repo.path, launch.argv, agentEnv(agent, process.env), launch.typed);
      submitted = true;
    }
    return { ...session, shipped: false, submitted, autoMerge: false, autoMergeInstructionIncluded: false };
  }

  /**
   * Deterministically commits any uncommitted changes in the session's worktree, pushes the branch to origin,
   * creates or reuses an open pull request on GitHub, and records autoMergeAskedAt when docs-only auto-merge applies.
   * Runs server-side without starting, resuming, or typing into an agent process.
   */
  shipSession(id: string, options?: ShipRequest): Promise<ShipResult> {
    return this.ship(id, options);
  }

  /** Automatic lifecycle delivery enters the exact same per-worktree lock and Ship operation as an explicit Ship. */
  deliverLifecycle(record: LifecycleDeliveryRecord): Promise<ShipResult> {
    const existing = this.shipping.get(record.sessionId);
    if (existing) return existing;
    let promise!: Promise<ShipResult>;
    promise = this.lockedFor(record.sessionId, async () => {
      const session = this.get(record.sessionId);
      if (isChangeless(session) || session.inPlace || session.adopted) throw new SessionError(409, "lifecycle delivery requires the managed session worktree");
      if (session.managedActionId !== record.actionId || session.worktreePath !== record.worktreePath || session.branch !== record.branch) throw new SessionError(409, "the managed action or worktree changed after checkpoint verification");
      const recoveringOperation = await lifecycleShipStillSafe(session, record);
      if (session.state === "running") {
        const completion = this.managedCompletion(session.id);
        if (!completion || completion.actionId !== record.actionId || completion.phase !== session.action) throw new SessionError(409, "the agent has not completed the current managed action");
      } else if (session.state !== "exited" || (session.exitCode !== 0 && !recoveringOperation)) {
        throw new SessionError(409, "the managed action did not complete successfully");
      }
      const expectedAction = record.phase === "proposal" ? "draft" : record.phase === "archive" ? "archive" : session.action;
      if (session.action !== expectedAction || (record.phase === "implementation" && session.action !== "implement" && session.action !== "fastForward")) throw new SessionError(409, "checkpoint phase no longer matches the managed action");
      if (await lifecycleContentHash(session.worktreePath) !== record.contentHash && !recoveringOperation) throw new SessionError(409, "worktree contents changed after checkpoint verification; wait for a fresh stable snapshot");
      const old = session.shipOperation;
      const status: ShipOperationStatus = old?.checkpointId === record.id ? { ...old, state: "running", updatedAt: new Date().toISOString() } : {
        operationId: randomUUID(), checkpointId: record.id, state: "running", stage: "preparing", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), committed: false, pushed: false,
      };
      status.checkpointId = record.id;
      session.shipOperation = status;
      await this.touch(session);
      const update = (stage: ShipOperationStage, patch: Partial<ShipOperationStatus> = {}) => {
        Object.assign(status, patch, { stage, updatedAt: new Date().toISOString() });
        session.shipOperation = status;
        this.touchLater(session);
      };
      try {
        const result = await this.shipNow(session.id, undefined, true, update, record, recoveringOperation);
        update("done", { state: "succeeded", pullRequestState: result.pullRequestState, pullRequestUrl: result.pullRequestUrl });
        return result;
      } catch (error) {
        update(status.state === "unknown" ? status.stage : "failed", { state: status.state === "unknown" ? "unknown" : "failed", error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }).finally(() => {
      if (this.shipping.get(record.sessionId) === promise) this.shipping.delete(record.sessionId);
    });
    this.shipping.set(record.sessionId, promise);
    return promise;
  }

  ship(id: string, options?: ShipRequest): Promise<ShipResult> {
    if (options?.finishTasks) return this.lockedFor(id, () => this.shipNow(id, options));
    const current = this.shipping.get(id);
    if (current) return current;
    const session = this.get(id);
    const now = new Date().toISOString();
    const status: ShipOperationStatus = {
      operationId: randomUUID(), state: "running", stage: "preparing", startedAt: now, updatedAt: now,
      committed: false, pushed: false,
    };
    session.shipOperation = status;
    this.touchLater(session);
    const update = (stage: ShipOperationStage, patch: Partial<ShipOperationStatus> = {}) => {
      Object.assign(status, patch, { stage, updatedAt: new Date().toISOString() });
      session.shipOperation = status;
      this.touchLater(session);
    };
    let promise!: Promise<ShipResult>;
    promise = this.lockedFor(id, () => this.shipNow(id, options, false, update)).then((result) => {
      update("done", { state: "succeeded", pullRequestState: result.pullRequestState, pullRequestUrl: result.pullRequestUrl });
      return result;
    }, (error: unknown) => {
      if (status.state === "unknown") this.touchLater(session);
      else update("failed", { state: "failed", failedStage: status.stage === "failed" || status.stage === "done" ? undefined : status.stage, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }).finally(() => {
      if (this.shipping.get(id) === promise) this.shipping.delete(id);
    });
    this.shipping.set(id, promise);
    return promise;
  }

  private async gitRead(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
    try {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      const out = (await new Response(proc.stdout).text()).trim();
      return { ok: (await proc.exited) === 0, out };
    } catch {
      return { ok: false, out: "" };
    }
  }

  private async refContainedInBase(repoPath: string, base: string, ref: string): Promise<boolean> {
    if ((await this.gitRead(repoPath, ["merge-base", "--is-ancestor", ref, base])).ok) return true;
    return contentIsInBase(repoPath, base, ref);
  }

  private async checkArchiveDelivery(
    repoPath: string,
    change: Pick<ChangeSnapshot, "repoId" | "name" | "created" | "recorded" | "branchMatch">,
    reuseBranch?: string,
    verifyLocalBase = false,
    sourceBranch?: string,
  ): Promise<void> {
    const implementation = (await this.deps.listPullRequests?.(change.repoId) ?? [])
      .filter((pr) => isImplementationPullRequest(change, pr));
    const openPrs = implementation.filter((pr) => pr.state === "open");
    const open = openPrs.find((pr) => pr.head === reuseBranch)
      ?? linkedPullRequest(change, [{ repoId: change.repoId, status: "ok", pullRequests: openPrs }]);
    if (open) throw new SessionError(409, `Merge implementation PR #${open.number} before archiving.`);
    if (reuseBranch && implementation.some((pr) => pr.head === reuseBranch)) {
      throw new SessionError(409, "Start Archive in its own session after ending the implementation session.");
    }
    if (!verifyLocalBase) return;

    const mergedPr = phasePullRequest(change, "implementation", implementation);
    const base = await baseRef(repoPath);
    if (mergedPr?.state === "merged") {
      if (!base) {
        throw new SessionError(409, `Cannot verify that the local default branch contains merged implementation PR #${mergedPr.number}; fetch or pull first.`);
      }
      if (mergedPr.headOid && /^[0-9a-f]{40}$/.test(mergedPr.headOid)) {
        const hasCommit = (await this.gitRead(repoPath, ["rev-parse", "--verify", "--quiet", `${mergedPr.headOid}^{commit}`])).ok;
        if (!hasCommit) {
          throw new SessionError(409, `Implementation PR #${mergedPr.number} is merged, but its commit is not in ${base} locally yet; fetch or pull first.`);
        }
        if (!(await this.refContainedInBase(repoPath, base, mergedPr.headOid))) {
          throw new SessionError(409, `Implementation PR #${mergedPr.number} is merged, but ${base} does not contain it locally yet; fetch or pull first.`);
        }
      }
      if (mergedPr.head && (await this.gitRead(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${mergedPr.head}`])).ok) {
        if (!(await this.refContainedInBase(repoPath, base, `refs/heads/${mergedPr.head}`))) {
          throw new SessionError(409, `Implementation PR #${mergedPr.number} is merged, but ${base} does not contain ${mergedPr.head} locally yet; fetch or pull first.`);
        }
      }
      return;
    }

    const candidateBranch = sourceBranch && sourceBranch !== proposalBranch(change.name) && !isArchiveBranch(change, sourceBranch)
      ? sourceBranch
      : change.recorded?.branch && isImplementationPullRequest(change, { head: change.recorded.branch })
        ? change.recorded.branch
        : sessionBranch("implement", change.name);
    if (candidateBranch && base && (await this.gitRead(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${candidateBranch}`])).ok) {
      if (!(await this.refContainedInBase(repoPath, base, `refs/heads/${candidateBranch}`))) {
        throw new SessionError(409, `Cannot verify that ${base} contains the merged implementation from ${candidateBranch}; merge and pull or fetch the default branch before archiving.`);
      }
    }
  }

  private async shipNow(id: string, options?: ShipRequest, automatic = false, progress?: (stage: ShipOperationStage, patch?: Partial<ShipOperationStatus>) => void, lifecycle?: LifecycleDeliveryRecord, recoveringOperation = false): Promise<ShipResult> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    if (session.inPlace) throw new SessionError(409, "this session runs in a folder that is not a git repository — there is no branch to commit or push");
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const repo = config.repos.find((r) => r.id === session.repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (isCleaningUp(repo.id)) throw new SessionError(409, "a cleanup of this repository is running");
    if (isDismissing(repo.id, session.change)) throw new SessionError(409, "this change is being dismissed");

    if (lifecycle) {
      if (!automatic || lifecycle.sessionId !== session.id || lifecycle.actionId !== session.managedActionId || lifecycle.worktreePath !== session.worktreePath || lifecycle.branch !== session.branch) throw new SessionError(409, "lifecycle checkpoint identity no longer matches this session");
      if (await lifecycleContentHash(session.worktreePath) !== lifecycle.contentHash && !recoveringOperation) throw new SessionError(409, "worktree contents changed before Ship could start; wait for a fresh stable snapshot");
    }

    const scanned = this.deps.getSnapshot().repos.find((r) => r.id === session.repoId);
    const change = scanned?.changes.find((c) => c.name === session.change) ?? { name: session.change, repoId: session.repoId };
    if (session.action === "archive" && !isArchiveBranch(change, session.branch)) {
      await this.checkArchiveDelivery(repo.path, change, session.branch);
      throw new SessionError(409, `Archive can only ship from its own archive worktree, not from ${session.branch ?? "the implementation branch"}. Start Archive to create an archive worktree.`);
    }
    const { work } = await readWorkStatus(repo.path, session.worktreePath);
    if (!SHIPPABLE_WORK.includes(work.state)) throw new SessionError(409, `there is nothing to ship (${work.state})`);

    if (options?.finishTasks) return this.finishTasksNow(session);
    const document = await readShipTaskDocument(session.worktreePath, session.change, scanned?.framework);
    if (!document.artifactsReady) throw new SessionError(409, "Required change artifacts are not ready in this checkout.");
    const preflightRequired = !tasksSettled(document.summary);
    if (automatic && preflightRequired && !isProposalSession(session) && !(lifecycle?.phase === "archive" && lifecycle.acceptedUnresolvedTasks === true && session.unresolvedArchiveAcceptedActionId === lifecycle.actionId)) throw new SessionError(409, "Tasks are unresolved or unverified. Finish tasks first.");
    if (!automatic && preflightRequired) {
      const preview = this.shipPreviews.get(id);
      const confirmed = preview && options?.confirmation === preview.token && document.fingerprint === preview.fingerprint && Date.now() - preview.at <= 5 * 60_000;
      if (!confirmed) {
        const token = randomUUID();
        this.shipPreviews.set(id, { token, fingerprint: document.fingerprint, at: Date.now() });
        return { ...session, shipped: false, submitted: false, autoMerge: false, autoMergeInstructionIncluded: false, preflight: { token, summary: document.summary } };
      }
      if (options?.confirmAllTasks) {
        if (!document.summary.verified || document.summary.truncated || !document.tasksPath || !document.changeDir) throw new SessionError(409, document.summary.reason ?? "The task file cannot be safely confirmed.");
        const confirmedTasks = await confirmAllTasks(document.tasksPath, session.worktreePath, document.changeDir, document.content);
        if (confirmedTasks !== "ok") {
          const fresh = await readShipTasks(session.worktreePath, session.change, scanned?.framework);
          const token = randomUUID();
          this.shipPreviews.set(id, { token, fingerprint: fresh.fingerprint, at: Date.now() });
          return { ...session, shipped: false, submitted: false, autoMerge: false, autoMergeInstructionIncluded: false, preflight: { token, summary: fresh.summary } };
        }
        this.deps.triggerScan?.();
      }
      this.shipPreviews.delete(id);
    } else if (options?.confirmAllTasks) {
      throw new SessionError(409, "There are no unresolved tasks to mark complete.");
    }
    const { summary, fingerprint, artifactsReady } = await this.sessionTasks(session);
    if (!artifactsReady) throw new SessionError(409, "Required change artifacts are not ready in this checkout.");
    const unresolved = !tasksSettled(summary);
    const proposalAutoShip = automatic && isProposalSession(session);
    if (automatic && unresolved && !proposalAutoShip && !(lifecycle?.phase === "archive" && lifecycle.acceptedUnresolvedTasks === true && session.unresolvedArchiveAcceptedActionId === lifecycle.actionId)) throw new SessionError(409, "Tasks are unresolved or unverified. Finish tasks first.");
    session.autoShipSuppressed = undefined;
    const branch = session.branch as string;

    // 1. Ensure .openspec.yaml records branch (or archive-branch)
    try {
      await recordBranchInWorktree(
        session.worktreePath,
        session.change,
        session.action === "archive" ? "archive-branch" : "branch",
        branch
      );
    } catch (err) {
      throw new SessionError(500, err instanceof Error ? err.message : String(err));
    }

    // 2. Check worktree git status
    const statusProc = Bun.spawn(["git", "status", "--porcelain=v1", "-z"], {
      cwd: session.worktreePath,
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    const statusOut = await new Response(statusProc.stdout).text();
    const hasUncommitted = statusOut.length > 0;
    const base = await baseRef(repo.path);
    if (lifecycle?.phase === "proposal") {
      const scope = await lifecycleProposalScope(session.worktreePath, base, session.change);
      if (!scope.allowed) throw new SessionError(409, `${scope.reason ?? "proposal scope could not be verified"}${scope.paths.length ? `: ${scope.paths.slice(0, 20).join(", ")}` : ""}`);
    }

    let latestSubject: string | undefined;
    let commitsAhead = 0;
    if (base) {
      const aheadProc = Bun.spawn(["git", "rev-list", "--count", `${base}..HEAD`], {
        cwd: session.worktreePath,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      const aheadText = (await new Response(aheadProc.stdout).text()).trim();
      if ((await aheadProc.exited) === 0) commitsAhead = Number(aheadText) || 0;
    }
    if (commitsAhead > 0) {
      const logProc = Bun.spawn(["git", "log", "-1", "--format=%s"], {
        cwd: session.worktreePath,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      const logText = (await new Response(logProc.stdout).text()).trim();
      if ((await logProc.exited) === 0 && logText) latestSubject = logText;
    }

    const title = options?.title?.trim() || defaultShipTitle(session, repo.prTitleConvention, latestSubject, !hasUncommitted && commitsAhead > 0);

    // 3. Stage and commit uncommitted changes if dirty
    if (hasUncommitted) {
      progress?.("committing");
      const commitRes = await commitWorktreeAll(session.worktreePath, title);
      if (!commitRes.ok) {
        throw new SessionError(500, commitRes.err || "could not commit worktree changes");
      }
    }
    progress?.("pushing", { committed: true });

    // 4. Push branch to origin if configured
    const origin = await originUrl(repo.path);
    if (origin) {
      const pushRes = await pushWorktreeBranch(session.worktreePath, branch, "origin");
      if (!pushRes.ok) {
        if (pushRes.timedOut) progress?.("pushing", { state: "unknown", pushUnknown: true, error: "git push timed out; the remote outcome is unknown. Retry Ship to verify it." });
        throw new SessionError(500, pushRes.err || "could not push branch to origin");
      }
      progress?.("pull-request", { pushed: true });
    } else {
      progress?.("pull-request");
    }

    // 5. Open or reuse pull request on GitHub
    let pullRequestUrl: string | undefined;
    let pullRequestNumber: number | undefined;
    let pullRequestState: "created" | "existing" | "unavailable" = "unavailable";

    const github = origin ? githubRepoFromRemote(origin) : undefined;
    if (github) {
      const cachedPrs = (await this.deps.listPullRequests?.(repo.id)) ?? [];
      const existingPr = cachedPrs.find((p) => p.head === branch && p.state === "open");
      if (existingPr) {
        pullRequestState = "existing";
        pullRequestUrl = existingPr.url;
        pullRequestNumber = existingPr.number;
      } else {
        const defBranch = (await defaultBranch(repo.path)) ?? "main";
        const prRes = await (this.deps.createPullRequest ?? createPullRequest)(github, {
          head: branch,
          base: defBranch,
          title,
          body: await shipDescription(session),
        });
        if (prRes.ok) {
          pullRequestState = "created";
          pullRequestUrl = prRes.url;
          const match = pullRequestUrl?.match(/\/pull\/(\d+)$/);
          pullRequestNumber = match ? Number(match[1]) : undefined;
        } else {
          if (prRes.failure?.outcomeUnknown) {
            progress?.("pull-request", { state: "unknown", error: "gh timed out; the pull request may have been created. Retry Ship to check for it." });
            throw new SessionError(504, "gh timed out; pull request outcome is unknown. Retry Ship to check for an existing pull request.");
          }
          const existsMatch = prRes.failure?.reason.match(/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/);
          if (existsMatch) {
            pullRequestState = "existing";
            pullRequestUrl = existsMatch[0];
            pullRequestNumber = Number(existsMatch[1]);
          } else {
            throw new SessionError(500, prRes.failure?.reason ?? "could not open pull request");
          }
        }
      }
      progress?.("refreshing", { pullRequestState, ...(pullRequestUrl ? { pullRequestUrl } : {}) });
      await this.deps.refreshPullRequests?.(repo.id);
    }

    // A push alone has no review destination. Only accept a URL for this repository's pull request.
    if (!github || !pullRequestUrl?.startsWith(`https://github.com/${github}/pull/`) || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/.test(pullRequestUrl)) {
      pullRequestState = "unavailable";
      pullRequestUrl = undefined;
      pullRequestNumber = undefined;
    }

    // 6. Check docs-only auto-merge
    const proposalAutoMerge = lifecycle?.phase === "proposal" && isProposalSession(session);
    const autoMerge =
      pullRequestState !== "unavailable" &&
      (!unresolved || proposalAutoShip) &&
      session.action !== "fastForward" &&
      (proposalAutoMerge || repo.agent?.autoMergeDocs === true) &&
      (await shipsOnlyOpenSpec(session.worktreePath, base));
    if (autoMerge) {
      session.autoMergeAskedAt = new Date().toISOString();
    }
    session.shipError = undefined;
    this.forgetWorktrees();
    await this.touch(session);

    this.report(session, { kind: "session-shipped", submitted: true });
    return {
      ...session,
      shipped: pullRequestState !== "unavailable",
      submitted: true,
      autoMerge,
      autoMergeInstructionIncluded: autoMerge,
      pullRequestState,
      taskSummary: summary,
      ...(pullRequestState === "unavailable" ? { shipWarning: "The branch was committed and pushed where a remote is configured, but no valid pull request URL is available. Review the branch and open its pull request." } : {}),
      ...(pullRequestUrl ? { pullRequestUrl } : {}),
      ...(pullRequestNumber ? { pullRequestNumber } : {}),
    };
  }

  /**
   * Asks the agent to make its branch merge into the base again (design D3). Deliberately shaped like `ship()` rather
   * than sharing a helper with it: both are load-bearing, their refusals are specified one by one, and fifteen
   * duplicated lines are cheaper to review than a parameterised abstraction over two callers.
   *
   * The dashboard resolves nothing itself — it merges, rebases, checks out, commits and pushes nothing. It hands over
   * a prompt; the agent works under its own permission prompts.
   */
  resolveConflicts(id: string, pullRequests?: RepoPullRequests): Promise<PromptResult> {
    return this.lockedFor(id, () => this.resolveConflictsNow(id, pullRequests));
  }

  private async resolveConflictsNow(id: string, pullRequests?: RepoPullRequests): Promise<PromptResult> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    if (session.inPlace) throw new SessionError(400, "this session runs in a folder that is not a git repository — there is no branch to merge");
    const { agent, repo } = await this.prepareRestart(session);
    // Re-read rather than trust the snapshot: the base or the branch may have moved since the user saw the badge.
    const { work, branch } = await readWorkStatus(repo.path, session.worktreePath);
    const pr = this.openPullRequestOf(session.repoId, session.change, pullRequests);
    // The pull request's own branch or nothing: an agent on another branch would push its fix where no pull request is.
    const onBranch = branch ?? session.branch;
    if (pr && onBranch !== pr.head) throw new SessionError(409, `this session works on ${onBranch ?? "no branch"}, but pull request #${pr.number} is on ${pr.head}`);
    const signal = conflictSignal([{ branch: onBranch, work, head: await headCommit(session.worktreePath) }], pr, pullRequests?.fetchedAt);
    if (!signal) throw new SessionError(409, `this branch has no conflicts to resolve (${work.state}${pr ? `, and GitHub reports #${pr.number} as ${pr.mergeable ?? "unknown"}` : ""})`);
    const prompt = resolveConflictsPrompt(agent, session.change, pr);
    this.forgetWorktrees();
    const proc = this.live.get(id)?.proc;
    if (session.state === "running" && proc) {
      const { submitted } = await this.submit(id, typable(prompt));
      this.report(session, { kind: "session-conflicts-resolve", submitted });
      return { ...session, submitted };
    }
    const model = resolveModel(this.deps.getConfig(), agent, session.action);
    const launch = await this.permissionLaunch(session, agent, prompt, resumeLaunch(agent, model), model);
    if (!Bun.which(launch.argv[0])) throw new SessionError(503, `${agent.name} was not found (${launch.argv[0]})`);
    await this.restart(session, repo.path, launch.argv, agentEnv(agent, process.env), launch.typed);
    this.report(session, { kind: "session-conflicts-resolve", submitted: true });
    return { ...session, submitted: true };
  }

  /** The change's linked pull request when it is open, by the shared link rule, from the server's own list only. */
  private openPullRequestOf(repoId: string, change: string, pullRequests: RepoPullRequests | undefined): PullRequest | undefined {
    const snapshot = this.deps
      .getSnapshot()
      .repos.find((r) => r.id === repoId)
      ?.changes.find((c) => c.name === change && !c.archived);
    if (!snapshot || !pullRequests || pullRequests.repoId !== repoId) return undefined;
    const pr = linkedPullRequest(snapshot, [pullRequests]);
    return pr?.state === "open" ? pr : undefined;
  }

  /**
   * Resolve conflicts for a change, decided before anything is created (resolve-pr-conflicts D2): into the change's
   * running session or its session worktree when that is on the pull request's head branch, else in a new worktree on
   * that head branch. The branch, number and base come from the cached list through the shared link rule; nothing in the
   * request can choose them. The dashboard fetches nothing and runs no `gh` for it.
   */
  private async openToResolve(repoId: unknown, change: string, pullRequests: RepoPullRequests | undefined): Promise<StartResult> {
    const config = this.deps.getConfig();
    const repo = config.repos.find((r) => r.id === repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repo.enabled) throw new SessionError(409, "the repository is not tracked");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    const scanned = this.deps.getSnapshot().repos.find((r) => r.id === repo.id);
    if (!scanned?.ok) throw new SessionError(409, "the repository's last scan failed");
    if (isCleaningUp(repo.id)) throw new SessionError(409, "a cleanup of this repository is running");
    if (isDismissing(repo.id, change)) throw new SessionError(409, "this change is being dismissed");
    const snapshot = scanned.changes.find((c) => c.name === change && !c.archived);
    if (!snapshot) throw new SessionError(404, "unknown change");
    if (scanned.isGit === false || scanned.noCommit === true) throw new SessionError(409, "this repository's sessions run in its folder, with no branch to resolve conflicts on");

    const pr = this.openPullRequestOf(repo.id, change, pullRequests);
    const sessions = changeSessions(this.list()).filter((s) => s.repoId === repo.id && s.change === change && !s.inPlace);
    // A proposal session may run beside the implementation's: the one on the pull request's branch comes first.
    const open = sessions.filter((s) => OPEN_SESSION_STATES.includes(s.state));
    const running = open.find((s) => pr !== undefined && s.branch === pr.head) ?? open[0];
    const trees = await this.changeTrees(repo, change, sessions);
    const signal = conflictSignal(trees, pr, pullRequests?.fetchedAt);
    if (!signal) throw new SessionError(409, `there are no conflicts to resolve for this change${pr ? ` (GitHub reports #${pr.number} as ${pr.mergeable ?? "unknown"})` : ""}`);

    // One session per change: a running one is where the prompt goes, if it is on the right branch.
    if (running) {
      const tree = trees.find((t) => t.path === running.worktreePath);
      const branch = tree?.branch ?? running.branch;
      if (pr && branch !== pr.head) throw new SessionError(409, `a session for this change is running on ${branch ?? "no branch"}, not on ${pr.head}, the branch of pull request #${pr.number}`);
      return { ...(await this.resolveConflictsNow(running.id, pullRequests)), autoMerge: false };
    }
    // An existing worktree on the right branch: the latest session in it is started again there, as Ship would.
    const recorded = signal.worktree && sessions.find((s) => s.worktreePath === signal.worktree?.path);
    if (recorded) return { ...(await this.resolveConflictsNow(recorded.id, pullRequests)), autoMerge: false };
    if (!pr || !signal.github) throw new SessionError(409, "there are no conflicts to resolve for this change");
    return this.startOnHeadBranch(repo, scanned, snapshot, pr, signal.worktree?.path);
  }

  /** The change's session worktrees as they are now — both names, plus any adopted one a session records — read-only. */
  private async changeTrees(repo: RepoConfig, change: string, sessions: readonly ChangeSession[]) {
    const paths = new Set([join(worktreesDir(), repo.id, worktreeName("implement", change)), join(worktreesDir(), repo.id, worktreeName("archive", change)), ...sessions.map((s) => s.worktreePath)]);
    const read = await Promise.all(
      [...paths].map(async (path) => {
        const { work, branch } = await readWorkStatus(repo.path, path);
        return work.state === "missing" ? undefined : { path, branch, work, head: await headCommit(path) };
      }),
    );
    return read.filter((t) => t !== undefined);
  }

  /** A new session for the change on its open pull request's head branch: a worktree created or adopted, nothing else. */
  private async startOnHeadBranch(repo: RepoConfig, scanned: RepoSnapshot, snapshot: ChangeSnapshot, pr: PullRequest, existing: string | undefined): Promise<StartResult> {
    const change = snapshot.name;
    const head = pr.head;
    // A missing answer refuses like a fork: refusing is safe until the next refresh says otherwise (design D4).
    if (pr.isCrossRepository !== false) throw new SessionError(409, `pull request #${pr.number} cannot be resolved here: its branch is in a fork`);
    if (!isBranchName(head)) throw new SessionError(409, `pull request #${pr.number} names a head branch the dashboard does not check out`);
    const defaults = scanned.defaultBranch ?? (await defaultBranch(repo.path));
    if (head === defaults) throw new SessionError(409, `pull request #${pr.number} is from ${head}, the default branch`);
    if (head === (await currentBranch(repo.path))) throw new SessionError(409, `${head} is checked out in the main checkout, which the dashboard never switches; resolve it there`);
    // A worktree already on the head branch whose session record is gone is used as it is, under its own name.
    const action: SessionAction = existing ? (existing === join(worktreesDir(), repo.id, worktreeName("archive", change)) ? "archive" : "implement") : head === sessionBranch("archive", change) ? "archive" : "implement";
    const path = existing ?? join(worktreesDir(), repo.id, worktreeName(action, change));
    // The worktree for that action exists but is on another branch: the user removes it or works there.
    if (!existing && (await stat(path).catch(() => undefined))) {
      const { branch } = await readWorkStatus(repo.path, path);
      throw new SessionError(409, `the worktree ${path} is on ${branch ?? "no branch"}, not on ${head}; remove it or resolve the conflicts there`);
    }

    const config = this.deps.getConfig();
    const agent = agentFor(config, repo, change);
    if (!agent) throw new SessionError(503, "no agent is configured");
    if (!Bun.which(agent.command[0])) throw new SessionError(503, `${agent.name} was not found (${agent.command[0]}); install it or change its command in Settings`);

    const now = new Date().toISOString();
    const session: ChangeSession = {
      id: randomUUID(),
      repoId: repo.id,
      change,
      action,
      agentId: agent.id,
      agentName: agent.name,
      permissionProfile: resolvePermissionPolicy(config, repo.id, change).profile,
      state: "running",
      worktreePath: path,
      branch: head,
      pullRequest: pr.number,
      createdAt: now,
      updatedAt: now,
      resumable: agent.resumeCommand !== undefined,
    };
    try {
      // Checked out in a worktree made outside the dashboard, with no session in it: the session works there.
      const elsewhere = await linkedWorktreeOf(repo.path, head);
      if (elsewhere && elsewhere !== path) {
        if (this.runningInFolder(elsewhere).length > 0) throw new SessionError(409, `another session is running in ${elsewhere}, where ${head} is checked out`);
        session.worktreePath = elsewhere;
        session.adopted = true;
      } else {
        await ensureWorktree(repo.path, path, head, { fromRemote: true, verify: "branch" });
      }
      await copyChangeIfMissing(snapshot.checkout?.path ?? repo.path, session.worktreePath, change);
    } catch (err) {
      if (err instanceof SessionError) throw err;
      throw new SessionError(err instanceof NoCommitError || err instanceof UnknownBranchError || err instanceof WorktreeMismatchError ? 409 : 500, err instanceof Error ? err.message : String(err));
    }
    const launch = await this.permissionLaunch(session, agent, resolveConflictsPrompt(agent, change, pr), undefined, resolveModel(config, agent));
    this.sessions.set(session.id, session);
    await this.store.saveMeta(session);
    this.start(session, launch.argv, agentEnv(agent, process.env), launch.typed);
    if (session.state === "running") {
      this.report(session, { kind: "session-started", action, agentName: session.agentName });
      this.report(session, { kind: "session-conflicts-resolve", submitted: true });
    }
    this.forgetWorktrees();
    for (const removed of await this.store.prune(this.list())) this.sessions.delete(removed);
    return { ...session, autoMerge: false };
  }

  /**
   * The next step of a change, in the session that is already running for it: the starter's prompt is submitted to the
   * terminal under the rules for text sent on the user's behalf — typed, then Enter as a separate key press only once
   * the agent has shown the text, so a selection menu is never confirmed.
   *
   * Every action the change's stage allows may be sent, Archive included — it is how a completed change is archived
   * without ending the agent that worked on it when there is no implementation pull request to keep separate. The
   * prompt runs where that session runs: the change's own worktree, or the folder itself for a repository without
   * git. Nothing is created and no git command that writes runs for it — only Archive's read-only docs-only check, in
   * a project with Docs auto-merge on; what the agent then does there is the agent's own doing.
   */
  prompt(id: string, input: { action?: unknown }): Promise<AutoMergePromptResult> {
    return this.lockedFor(id, () => this.promptNow(id, input));
  }

  private async promptNow(id: string, input: { action?: unknown }): Promise<AutoMergePromptResult> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    if (!SESSION_ACTIONS.includes(input.action as SessionAction)) throw new SessionError(400, "unknown action");
    const action = input.action as SessionAction;
    const proc = this.live.get(id)?.proc;
    if (session.state !== "running" || !proc) throw new SessionError(409, "the session is not running");
    const change = this.deps
      .getSnapshot()
      .repos.find((r) => r.id === session.repoId)
      ?.changes.find((c) => c.name === session.change && !c.archived);
    if (!change) throw new SessionError(404, "unknown change");
    const heldBack = action === "implement" ? blockedReason(change) : action === "fastForward" ? blockedReason(change, "Fast-forward") : action === "draft" ? pastDraftingReason(change) : undefined;
    if (heldBack) throw new SessionError(400, heldBack);
    if (!availableActions(change).includes(action)) throw new SessionError(400, `"${action}" is not available for this change in its current stage`);
    const agent = config.agentSessions.agents.find((a) => a.id === session.agentId);
    const draftModel = action === "draft" && agent ? resolveModel(config, agent, "draft") : undefined;
    const implementModel = action === "draft" && agent ? resolveModel(config, agent, "implement") : undefined;
    const implementModelCandidates = draftModel && implementModel && draftModel !== implementModel ? { draft: draftModel, implement: implementModel } : undefined;
    if (!agent || !openingPrompt(agent, action, session.change, { implementModelCandidates })) throw new SessionError(400, `${session.agentName} has no "${action}" prompt configured`);
    // The proposal's session drafts and nothing else: implementing there would put code into the proposal pull request.
    if (action !== "draft" && isProposalSession(session)) throw new SessionError(409, `this session drafts the proposal on ${session.branch}; start "${action}" as a session of its own`);
    if (action === "archive" && !session.inPlace && !isArchiveBranch(change, session.branch)) {
      const repoPath = config.repos.find((r) => r.id === session.repoId)?.path ?? "";
      await this.checkArchiveDelivery(repoPath, change, session.branch);
    }
    // Archive sent here runs where this session runs — often an Implement worktree with code in it, which the check sees.
    const repo = config.repos.find((r) => r.id === session.repoId);
    const autoMerge = repo !== undefined && (await this.docsAutoMerge(repo, session, action));
    // Checked before the action or the auto-merge record changes: a prompt that cannot be typed changes nothing (D1).
    let nextPrompt = openingPrompt(agent, action, session.change, { implementModelCandidates}) as string;
    session.managedActionId = randomUUID();
    delete session.phaseCompletionConfirmedActionId;
    delete session.phaseCompletionConfirmedRevision;
    delete session.unresolvedArchiveAcceptedActionId;
    const framework = this.deps.getSnapshot().repos.find((r) => r.id === session.repoId)?.framework;
    if (framework === "openspec" && ["draft", "implement", "validate", "archive", "fastForward"].includes(action)) {
      const workflow = await this.checkedOpenSpecWorkflow(session.worktreePath, session.change, action);
      session.workflowMode = workflow.mode;
      nextPrompt = `${nextPrompt} ${workflow.instruction} ${completionReportInstruction(session, action)}`;
    }
    const text = typable(nextPrompt);
    // The recorded action is what the user asked for, whether or not the agent's terminal echoed the prompt in time.
    session.action = action;
    if (autoMerge) session.autoMergeAskedAt = new Date().toISOString();
    this.touchLater(session);
    const { submitted } = await this.submit(id, text);
    if (submitted) {
      session.autoShipSuppressed = undefined;
      this.touchLater(session);
    }
    return { ...session, submitted, autoMerge };
  }

  /** Records that this session's prompt just carried the docs auto-merge instruction (auto-merge-cleanup D1); the latest wins. */
  private askedForAutoMerge(session: ChangeSession): void {
    session.autoMergeAskedAt = new Date().toISOString();
    this.touchLater(session);
  }

  /**
   * A pull-request query for `repoId` has completed: eligible sessions whose own pull request merged are ended,
   * under the docs auto-merge rule or the general rule when enabled, and their worktrees removed under the same
   * checks as the end-session dialog (auto-merge-cleanup D3, D4). Decided from the list and read-only git only — no
   * query, no fetch, and the branch is kept for repository cleanup. Once a session carries `autoEnded` it never
   * matches again until its agent starts again, so seeing the same merged pull request twice changes nothing.
   */
  async endMergedSessions(repoId: string, pullRequests: readonly PullRequest[]): Promise<void> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) return;
    const repo = config.repos.find((r) => r.id === repoId);
    if (!repo) return;
    const autoMergeEnabled = repo.agent?.autoMergeDocs === true;
    const candidate = (session: ChangeSession) => session.repoId === repoId && !session.inPlace && !session.adopted && !session.autoShipSuppressed && !session.autoEnded && !this.autoEnding.has(session.id) && (session.autoMergeAskedAt !== undefined && autoMergeEnabled || config.agentSessions.endMergedSessions !== false);
    if (!changeSessions(this.list()).some(candidate)) return;
    // Only the session's own pull request: not from a fork — an unknown answer counts as one — and into the default
    // branch as known locally, read once per call (D6), as the ready-merge and Resolve conflicts already require.
    const base = await defaultBranch(repo.path);
    if (base === undefined) return;
    for (const session of changeSessions(this.list())) {
      if (!candidate(session)) continue;
      const isAutoMergeSession = session.autoMergeAskedAt !== undefined && autoMergeEnabled;
      const startedAt = Date.parse(session.agentStartedAt ?? session.createdAt);
      const merged = pullRequests.find((pr) => pr.state === "merged" && pr.isCrossRepository === false && pr.base === base && pr.head === session.branch && pr.mergedAt !== undefined && Date.parse(pr.mergedAt) > startedAt && (!isAutoMergeSession || Date.parse(pr.mergedAt) > Date.parse(session.autoMergeAskedAt as string)));
      if (!merged) continue;
      // Taken before the first per-session await, including the general rule's read-only checks.
      this.autoEnding.add(session.id);
      try {
        if (!isAutoMergeSession) {
          const work = await readWorkStatus(repo.path, session.worktreePath);
          if (work.work.state === "uncommitted" || work.work.state === "missing") continue;
          const head = await headCommit(session.worktreePath);
          if (work.work.state !== "merged" && (merged.headOid === undefined || head !== merged.headOid)) continue;
        }
        // A user may have resumed the agent while git was answering about the previous start.
        if (Date.parse(session.agentStartedAt ?? session.createdAt) !== startedAt) continue;
        // Nothing left to end or remove: the user already ended the session and removed its worktree.
        if (session.state !== "running" && !(await stat(session.worktreePath).catch(() => undefined))) continue;
        const { worktree } = await this.close(session.id, { removeWorktree: true });
        const gone = worktree?.reason === "worktree no longer exists";
        const removed = worktree?.removable === true || gone;
        session.autoEnded = { pr: merged.number, at: new Date().toISOString(), removed, ...(removed || !worktree?.reason ? {} : { reason: worktree.reason }) };
        await this.touch(session);
        this.report(session, { kind: "session-auto-ended", pr: merged.number, removed, ...(session.autoEnded.reason ? { reason: session.autoEnded.reason } : {}) });
      } finally {
        this.autoEnding.delete(session.id);
      }
    }
  }

  /**
   * Directly merges the session's ready pull request (or proposal pull request when `options.proposal` is true)
   * via `gh pr merge --squash --match-head-commit <headOid>` on the server.
   * Works on both running and exited sessions without typing into an agent.
   */
  merge(id: string, pullRequests: readonly PullRequest[], options?: { proposal?: boolean }): Promise<MergeResult> {
    return this.mergeSessionPullRequest(id, pullRequests, options);
  }

  async mergeSessionPullRequest(id: string, pullRequests: readonly PullRequest[], options?: { proposal?: boolean }): Promise<MergeResult> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    if (session.inPlace) throw new SessionError(409, "this session runs in a folder that is not a git repository — there is no pull request to merge");
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const repo = config.repos.find((r) => r.id === session.repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");

    const targetBranch = options?.proposal ? proposalBranch(session.change) : (session.branch as string);
    const pr = pullRequests.find((p) => p.state === "open" && p.head === targetBranch);
    if (!pr) throw new SessionError(409, "this session's branch has no open pull request in the last pull-request list");

    const readiness = pullRequestReadiness(pr);
    if (!readiness?.ready) throw new SessionError(409, `pull request #${pr.number} is not ready to merge (${readiness ? readinessDetail(readiness) : "unknown"})`);
    if (!pr.headOid || !/^[0-9a-f]{40}$/.test(pr.headOid)) throw new SessionError(409, `the pull-request list names no head commit for #${pr.number}; refresh it first`);

    const origin = await originUrl(repo.path);
    const github = origin ? githubRepoFromRemote(origin) : undefined;
    if (!github) throw new SessionError(409, "the repository's origin is not on GitHub");

    session.mergeAsked = { pr: pr.number, head: pr.headOid, at: new Date().toISOString(), submitted: true, by: "user" };
    await this.touch(session);

    const mergeRes = await mergePullRequest(github, pr.number, pr.headOid);
    if (!mergeRes.ok) {
      if (mergeRes.failure?.kind === "unavailable") {
        throw new SessionError(503, mergeRes.failure.reason);
      }
      throw new SessionError(409, mergeRes.failure?.reason ?? "could not merge pull request");
    }

    await this.deps.refreshPullRequests?.(repo.id);
    this.report(session, { kind: "session-merge", pr: pr.number, by: "user", submitted: true });
    return { ...session, merged: true, number: pr.number, headOid: pr.headOid, submitted: true };
  }

  /**
   * A pull-request query for `repoId` has completed with a good list: each session (running or exited)
   * whose open pull request is ready, docs-only and at the commit its worktree has checked out is merged
   * directly via `gh pr merge` on the server, once per pull request and head commit.
   */
  async requestReadyMerges(repoId: string, pullRequests: readonly PullRequest[]): Promise<void> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) return;
    const repo = config.repos.find((r) => r.id === repoId);
    if (!repo || repo.agent?.enabled === false) return;

    const askedFor = (session: ChangeSession, pr: PullRequest) =>
      session.mergeAsked?.pr === pr.number && session.mergeAsked.head === pr.headOid;

    const sessions = changeSessions(this.list());
    for (const session of sessions) {
      if (
        session.repoId !== repoId ||
        session.inPlace ||
        session.adopted ||
        !session.autoMergeAskedAt ||
        session.autoShipSuppressed ||
        session.autoEnded ||
        session.action === "fastForward"
      ) {
        continue;
      }
      const proposal = isProposalSession(session);
      if (!proposal && repo.agent?.autoMergeDocs !== true) continue;
      if (this.merging.has(session.id)) continue;

      const pr = pullRequests.find((p) => p.state === "open" && p.head === session.branch);
      if (!pr || !mergeReady(pr)) continue;
      const previous = session.mergeAsked;
      const sameHead = askedFor(session, pr);
      if (sameHead && (!previous?.failure || previous.outcomeUnknown || (previous.attempts ?? 0) >= 3)) continue;

      this.merging.add(session.id);
      try {
        const defBranch = await defaultBranch(repo.path);
        if (pr.base !== defBranch) continue;
        if ((await headCommit(session.worktreePath)) !== pr.headOid) continue;
        if (!(await shipsOnlyOpenSpec(session.worktreePath, await baseRef(repo.path)))) continue;
        if (!isProposalSession(session) && !tasksSettled((await this.sessionTasks(session)).summary)) continue;
        const latest = session.mergeAsked;
        if (latest?.pr === pr.number && latest.head === pr.headOid && (!latest.failure || latest.outcomeUnknown || (latest.attempts ?? 0) >= 3)) continue;

        const asked: MergeAsked = { pr: pr.number, head: pr.headOid as string, at: new Date().toISOString(), by: "dashboard", submitted: true, attempts: (sameHead ? previous?.attempts ?? 0 : 0) + 1 };
        session.mergeAsked = asked;
        await this.touch(session);

        const origin = await originUrl(repo.path);
        const github = origin ? githubRepoFromRemote(origin) : undefined;
        if (!github) {
          session.mergeAsked = { ...asked, failure: "Repository origin is unavailable" };
          await this.touch(session);
          continue;
        }

        const mergeRes = await mergePullRequest(github, pr.number, pr.headOid as string);
        if (mergeRes.ok) {
          this.report(session, { kind: "session-merge", pr: pr.number, by: "dashboard", submitted: true });
          await this.deps.refreshPullRequests?.(repo.id);
        } else {
          session.mergeAsked = { ...asked, failure: mergeRes.failure?.reason ?? "Could not merge pull request", outcomeUnknown: mergeRes.failure?.outcomeUnknown === true };
          await this.touch(session);
        }
      } finally {
        this.merging.delete(session.id);
      }
    }
  }

  /** For worktrees whose session record is gone; the path is built here, never taken from the request. */
  async removeWorktreeByName(input: { repoId?: unknown; name?: unknown }): Promise<Removable> {
    if (typeof input.name !== "string" || !WORKTREE_NAME.test(input.name)) throw new SessionError(400, "invalid worktree name");
    const repo = this.deps.getConfig().repos.find((r) => r.id === input.repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    const path = join(worktreesDir(), repo.id, input.name);
    if (this.list().some((s) => s.worktreePath === path && s.state === "running")) throw new SessionError(409, "a session is running in this worktree");
    const { work } = await readWorkStatus(repo.path, path);
    if (work.state === "missing") throw new SessionError(404, "unknown worktree");
    this.forgetWorktrees();
    return removeWorktree(repo.path, path, work.state === "merged");
  }

  /** The editor command in effect and whether its executable is found, for the session list (editor-launch). */
  editor(): { command: string[]; found: boolean } {
    const command = editorCommand(this.deps.getConfig().agentSessions);
    return { command, found: editorFound(command) };
  }

  /**
   * Open in editor for a change session: its working directory — the worktree, or the tracked folder of an in-place
   * session — from the session record. Running or ended alike; the session itself is not touched.
   */
  async openEditor(id: string): Promise<{ started: true; command: string[] }> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(400, notAChange(session));
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    const repo = config.repos.find((r) => r.id === session.repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    return this.startEditor(session.worktreePath);
  }

  /** Open in editor for a session worktree, by name, resolved from the server's own session worktree list. */
  async openWorktreeEditor(input: { repoId?: unknown; name?: unknown }): Promise<{ started: true; command: string[] }> {
    const config = this.deps.getConfig();
    if (!config.agentSessions.enabled) throw new SessionError(403, "agent sessions are disabled");
    if (typeof input.name !== "string" || !WORKTREE_NAME.test(input.name)) throw new SessionError(400, "invalid worktree name");
    const repo = config.repos.find((r) => r.id === input.repoId);
    if (!repo) throw new SessionError(404, "unknown repository");
    if (!repoAgentEnabled(repo)) throw new SessionError(403, "agent sessions are switched off for this repository");
    const worktree = (await this.worktrees()).find((w) => w.repoId === repo.id && w.name === input.name);
    if (!worktree) throw new SessionError(404, "unknown worktree");
    return this.startEditor(worktree.path);
  }

  private async startEditor(folder: string): Promise<{ started: true; command: string[] }> {
    const argv = editorArgv(this.deps.getConfig().agentSessions, folder);
    try {
      await openEditor(argv, folder);
    } catch (err) {
      if (err instanceof EditorError) throw new SessionError(err.status, err.message);
      throw err;
    }
    return { started: true, command: argv };
  }

  /** Continues the agent's latest conversation in the session's worktree, in the same session record. */
  resume(id: string): Promise<Session> {
    return this.lockedFor(id, () => this.resumeNow(id));
  }

  private async resumeNow(id: string): Promise<Session> {
    const session = this.get(id);
    if (session.state === "running") return session;
    const { agent, repoPath } = isConsole(session)
      ? { ...(await this.prepareConsoleRestart(session)), repoPath: undefined }
      : isIntegration(session)
        ? { ...this.prepareIntegrationRestart(session), repoPath: undefined }
        : isProjectConsole(session)
          ? { ...(await this.prepareProjectConsoleRestart(session)), repoPath: undefined }
          : await this.prepareRestart(session).then(({ agent, repo }) => ({ agent, repoPath: repo.path }));
    const resume = resumeLaunch(agent, resolveModel(this.deps.getConfig(), agent, isChangeless(session) ? undefined : session.action));
    if (!resume) throw new SessionError(400, "this agent has no resume command configured");
    if (!Bun.which(resume[0])) throw new SessionError(503, `${agent.name} was not found (${resume[0]})`);
    if (isProjectConsole(session)) {
      const config = this.deps.getConfig();
      const policy = resolvePermissionPolicy(config, session.repoId);
      const permissionArgs = permissionAdapters.resolve(agent.id).preview(agent, policy).args;
      await this.restart(session, undefined, withPermissionArgs(agent, resume, permissionArgs), agentEnv(agent, process.env));
    } else if (!isChangeless(session)) {
      const launch = await this.permissionLaunch(session, agent, "", resume, resolveModel(this.deps.getConfig(), agent, session.action));
      await this.restart(session, repoPath, launch.argv, agentEnv(agent, process.env), launch.typed);
    } else await this.restart(session, repoPath, resume, agentEnv(agent, process.env));
    return session;
  }

  private start(session: Session, argv: string[], env: Record<string, string>, typed?: string): void {
    if (!isChangeless(session)) {
      session.agentStartedAt = new Date().toISOString();
      session.autoEnded = undefined;
      this.touchLater(session);
    }
    const live: Live = { scrollback: this.live.get(session.id)?.scrollback ?? new Scrollback(), viewers: this.live.get(session.id)?.viewers ?? new Set(), lastStamp: 0, startedAt: 0, echoUntil: 0, lastUserInputAt: 0 };
    // A report never outlives the process that wrote it: whatever an earlier run left is gone before this one starts.
    const stateFile = this.store.statePath(session.id);
    const activityFile = this.store.activityPath(session.id);
    rmSync(activityFile, { force: true });
    rmSync(stateFile, { force: true });
    delete session.waitingReportedAt;
    env = { ...env, [STATE_FILE_ENV]: stateFile, [ACTIVITY_FILE_ENV]: activityFile };
    live.startedAt = Date.now();
    this.live.set(session.id, live);
    let proc: TerminalProcess;
    try {
      proc = (this.deps.spawnTerminal ?? spawnTerminal)({ argv, cwd: session.worktreePath, env, onData: (chunk) => this.onOutput(session, live, chunk) });
    } catch (err) {
      session.state = "failed";
      session.error = `could not start the agent: ${err instanceof Error ? err.message : String(err)}`;
      this.touchLater(session);
      this.report(session, { kind: "session-ended", error: session.error });
      this.runningChanged();
      return;
    }
    live.proc = proc;
    this.runningChanged();
    if (typed) {
      // Submitted, not written blind: an agent that opens with a dialog instead of a prompt must not get an Enter.
      const timer = setTimeout(() => live.proc === proc && void this.submit(session.id, typed).catch(() => {}), this.deps.typePromptDelayMs ?? TYPE_PROMPT_DELAY_MS);
      (timer as { unref?: () => void }).unref?.();
    }
    void proc.exited.then((code) => {
      if (live.proc !== proc) return;
      live.proc = undefined;
      // Kept, not dropped: `state` turns `exited` before the record is written, so only this promise says when it is.
      // Best effort like `touchLater`: a failed write must not become an unhandled rejection.
      const ended = this.end(session, code).catch(() => undefined);
      this.ending.set(session.id, ended);
      void ended.then(() => this.ending.get(session.id) === ended && this.ending.delete(session.id));
    });
  }

  private onOutput(session: Session, live: Live, chunk: Uint8Array): void {
    live.scrollback.push(chunk);
    for (const viewer of live.viewers) viewer(chunk);
    const now = Date.now();
    if (now < live.echoUntil) return; // the agent answering a resize or input: shown, but not activity
    session.lastOutputAt = new Date(now).toISOString();
    if (now - live.lastStamp > OUTPUT_STAMP_MS) {
      live.lastStamp = now;
      this.touchLater(session);
    }
  }

  /** Output for the next moment is the agent answering what the dashboard just passed on (see `ECHO_WINDOW_MS`). */
  private expectEcho(live: Live, userInput: boolean): void {
    const now = Date.now();
    live.echoUntil = now + (this.deps.echoWindowMs ?? ECHO_WINDOW_MS);
    if (userInput) live.lastUserInputAt = now;
  }

  /**
   * Reads every running session's state file and sets `waitingReportedAt` while its report is a current `waiting` —
   * written after the process started and after the user's latest input. Run before the sessions are listed, so the
   * list is as fresh as its poll; nothing reads the files while nobody looks.
   */
  async readReports(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map(async (session) => {
        const live = this.live.get(session.id);
        if (session.state !== "running" || !live?.proc) {
          delete session.waitingReportedAt;
          return;
        }
        const [legacy, activity] = await Promise.all([
          readReport(this.store.statePath(session.id), live.report),
          readReport(this.store.activityPath(session.id), live.activityReport),
        ]);
        if (this.live.get(session.id) !== live || !live.proc || session.state !== "running") return;
        live.report = legacy;
        live.activityReport = activity;
        const report = activity && (!legacy || activity.mtimeMs >= legacy.mtimeMs) ? activity : legacy;
        if (!isChangeless(session) && session.managedActionId) {
          const completion = await readCompletionReport(this.store.statePath(session.id));
          if (this.live.get(session.id) !== live || !live.proc) return;
          live.completionReport = completion?.actionId === session.managedActionId && completion?.phase === session.action ? completion : undefined;
        }
        const current = report && report.mtimeMs > live.startedAt && report.mtimeMs > live.lastUserInputAt ? report : undefined;
        live.current = current?.state;
        if (current?.state === "waiting") session.waitingReportedAt = new Date(current.mtimeMs).toISOString();
        else delete session.waitingReportedAt;
      }),
    );
  }

  private async shouldAutoShipOnExit(session: ChangeSession): Promise<boolean> {
    if (session.inPlace || session.adopted || session.autoShipSuppressed || isChangeless(session)) return false;
    const repo = this.deps.getConfig().repos.find((r) => r.id === session.repoId);
    if (!repo) return false;

    if (session.action === "draft" && isProposalSession(session)) {
      if (repo.agent?.autoMergeDocs !== true) return false;
      const base = await baseRef(repo.path);
      const docsOnly = await shipsOnlyOpenSpec(session.worktreePath, base);
      if (!docsOnly) return false;

      const changeDir = join(session.worktreePath, "openspec/changes", session.change);
      const source = new LocalRepoSource(session.worktreePath);
      const outputs = await openSpec.readChangeOutputs(source, { schema: DEFAULT_SCHEMA }, { name: session.change, dir: changeDir }).catch(() => undefined);
      if (!outputs || outputs.artifacts.length === 0) return false;
      const requiredArtifacts = outputs.artifacts.filter((a) => a.required);
      return requiredArtifacts.length > 0 && requiredArtifacts.every((a) => a.status === "done");
    }

    if (session.action === "archive") {
      const archiveBase = join(session.worktreePath, "openspec/changes/archive");
      const entries = await readdir(archiveBase).catch(() => [] as string[]);
      const hasArchive = entries.some((e) => e.endsWith(`-${session.change}`));
      const activeExists = await stat(join(session.worktreePath, "openspec/changes", session.change)).then(() => true, () => false);
      return hasArchive || !activeExists;
    }

    if (session.action === "fastForward") {
      return tasksSettled((await this.sessionTasks(session)).summary);
    }

    return false;
  }

  private async end(session: Session, exitCode: number | null, error?: string): Promise<void> {
    session.state = "exited";
    delete session.waitingReportedAt;
    this.runningChanged();
    session.exitCode = exitCode;
    if (error) session.error = error;
    this.forgetWorktrees();
    const live = this.live.get(session.id);
    if (live) await this.store.saveOutput(session.id, live.scrollback.bytes()).catch(() => undefined);
    await this.touch(session);
    if (!this.autoEnding.has(session.id)) this.report(session, { kind: "session-ended", ...(exitCode === null ? {} : { exitCode }), ...(error ? { error } : {}) });
    if (isIntegration(session)) {
      try {
        this.deps.onIntegrationEnded?.(session);
      } catch {
        // re-checking the marker is best effort; discovery checks it again anyway
      }
    }
    for (const viewer of live?.viewers ?? []) viewer(new Uint8Array()); // an empty chunk tells viewers the process ended

    if (
      exitCode === 0 &&
      !error &&
      !this.autoEnding.has(session.id) &&
      !this.handingOffSourceIds.has(session.id) &&
      !isChangeless(session) &&
      !session.inPlace
    ) {
      const changeSession = session as ChangeSession;
      if (await this.shouldAutoShipOnExit(changeSession).catch(() => false)) {
        try {
          await this.lockedFor(session.id, () => this.shipNow(session.id, undefined, true));
        } catch (err) {
          changeSession.shipError = err instanceof Error ? err.message : String(err);
          await this.touch(changeSession);
        }
      }
    }
  }

  /** Whether any session runs at all: keep-awake's periodic evaluation exists only while one does. */
  anyRunning(): boolean {
    return this.list().some((s) => s.state === "running" && this.live.get(s.id)?.proc !== undefined);
  }

  /**
   * How many sessions are busy at `now` (openspec/specs/keep-awake): every kind counts, and only the time of the last
   * output that counts as activity and the agent's current report decide — never what the agent printed.
   */
  busyCount(now = Date.now()): number {
    return this.list().filter((session) => {
      const live = this.live.get(session.id);
      const lastOutputAt = session.lastOutputAt === undefined ? undefined : Date.parse(session.lastOutputAt);
      return isBusy({ running: session.state === "running" && live?.proc !== undefined, lastOutputAt, current: live?.current }, now);
    }).length;
  }

  private runningChanged(): void {
    try {
      this.deps.onRunningChanged?.();
    } catch {
      // keep-awake is a convenience; it must never get in a session's way
    }
  }

  /** The activity log is about changes; the consoles and integrations belong to none, so none of them is reported. */
  private report(session: Session, activity: SessionActivity): void {
    if (isChangeless(session)) return;
    try {
      this.deps.onActivity?.(session, activity);
    } catch {
      // the feed is history only; it must never get in a session's way
    }
  }

  /**
   * Attaches a viewer: returns what the terminal has shown so far and then streams new output. For an ended session
   * the stored tail is returned and nothing follows.
   */
  async attach(id: string, viewer: Viewer): Promise<{ scrollback: Uint8Array; detach: () => void }> {
    const session = this.get(id);
    const live = this.live.get(id);
    if (!live) return { scrollback: await this.store.readOutput(session.id), detach: () => {} };
    live.viewers.add(viewer);
    return { scrollback: live.scrollback.bytes(), detach: () => live.viewers.delete(viewer) };
  }

  /** Keystrokes from a viewer. Input that is only the terminal's own replies (focus, cursor reports) is not the user's. */
  write(id: string, data: string): void {
    const live = this.live.get(id);
    if (!live?.proc) return;
    const userInput = !terminalRepliesOnly(data);
    if (userInput) {
      const session = this.get(id);
      if (!isChangeless(session) && session.managedActionId && (session.phaseCompletionConfirmedActionId === session.managedActionId || session.unresolvedArchiveAcceptedActionId === session.managedActionId || live.completionReport?.actionId === session.managedActionId)) {
        session.managedActionId = randomUUID();
        delete session.phaseCompletionConfirmedActionId;
        delete session.phaseCompletionConfirmedRevision;
        delete session.unresolvedArchiveAcceptedActionId;
        live.completionReport = undefined;
        this.touchLater(session);
      }
    }
    this.expectEcho(live, userInput);
    live.proc.write(data);
  }

  /**
   * Sends text on the user's behalf: typed, and submitted with a separate Enter only once the agent's terminal has
   * shown it (see submit.ts). Keystrokes never come through here — they go through `write`, unobserved. `async`, so a
   * refusal is always a rejected promise: thrown synchronously from the typed-prompt timer it would end the dashboard.
   */
  async submit(id: string, text: unknown): Promise<{ submitted: boolean }> {
    const session = this.get(id);
    if (!validSubmission(text)) throw new SessionError(400, "only plain text of at most 4096 characters can be submitted");
    const live = this.live.get(id);
    const proc = live?.proc;
    if (session.state !== "running" || !live || !proc) throw new SessionError(409, "the session is not running");
    const run = async () => {
      if (live.proc !== proc) return { submitted: false };
      return submitText(
        {
          write: (data) => {
            if (live.proc !== proc) return;
            this.expectEcho(live, true);
            proc.write(data);
          },
          onOutput: (listener) => {
            live.viewers.add(listener);
            return () => live.viewers.delete(listener);
          },
        },
        text,
        this.deps.submitTimings,
      );
    };
    const result = (live.submitting ?? Promise.resolve()).then(run, run);
    live.submitting = result.catch(() => {});
    return result;
  }

  /** Follows a viewer's size. The redraw it provokes is not activity, and a resize is never the user answering. */
  resize(id: string, cols: number, rows: number): void {
    const live = this.live.get(id);
    if (!live?.proc) return;
    this.expectEcho(live, false);
    live.proc.resize(cols, rows);
  }

  /** Ends the agent (as closing its terminal window would) and optionally removes the worktree when that is safe. */
  async close(id: string, options: { removeWorktree?: boolean } = {}): Promise<{ session: Session; worktree?: Removable }> {
    const session = this.get(id);
    const proc = this.live.get(id)?.proc;
    if (proc) {
      proc.kill();
      await proc.exited;
      // `end` runs from the exit handler; wait for the state it writes
      for (let i = 0; i < 50 && session.state === "running"; i++) await new Promise((r) => setTimeout(r, 20));
      await this.ending.get(id);
    }
    let worktree: Removable | undefined;
    if (isChangeless(session)) {
      // None has a worktree of its own: ending it ends the agent and nothing else.
    } else if (options.removeWorktree && session.adopted) {
      worktree = NOT_OURS;
    } else if (options.removeWorktree) {
      // Under the change's lock, so a start reusing the worktree cannot slip in between the check and the removal (D4).
      worktree = await this.withChangeLock(session.repoId, session.change, () => this.removeSessionWorktree(session));
    }
    return { session, worktree };
  }

  /**
   * Ends the agent like `close`, then removes its worktree in the background (cleanup-background): resolves once the
   * session has ended and the removal is recorded as pending, never later. A failed end starts nothing. The removal is
   * the one `close` makes — under the change's lock, re-checked at that moment — and its outcome is stored on the
   * session (`cleanup`), not returned.
   */
  async closeInBackground(id: string): Promise<{ session: Session; cleanup: SessionCleanup }> {
    const session = this.cleanableChange(id);
    await this.close(id);
    const cleanup = await this.cleanups.start(session, "worktree", async () =>
      removalOutcome(session.adopted ? NOT_OURS : await this.withChangeLock(session.repoId, session.change, () => this.removeSessionWorktree(session))),
    );
    return { session, cleanup };
  }

  /**
   * Runs a stale cleanup the user confirmed for an ended session in the background, recorded on that session like the
   * plain removal. `run` is the cleanup route's own, with its own re-checks; this only refuses a session still running.
   */
  async staleCleanupInBackground(id: string, run: () => Promise<StaleCleanupResult>): Promise<{ session: Session; cleanup: SessionCleanup }> {
    const session = this.cleanableChange(id);
    if (session.state === "running") throw new SessionError(409, "end the session before cleaning up after it");
    const cleanup = await this.cleanups.start(session, "stale", async () => staleOutcome(await run(), session));
    return { session, cleanup };
  }

  /** Resolves once the session's background cleanup, if any, has finished and its outcome is stored. */
  cleanupSettled(id: string): Promise<void> {
    return this.cleanups.settled(id);
  }

  /** A change session with a worktree of its own and no cleanup running for it: the only kind a cleanup is started for. */
  private cleanableChange(id: string): ChangeSession {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    if (session.inPlace) throw new SessionError(409, "this session ran in the repository folder itself, so it has no worktree to clean up");
    if (this.cleanups.isRunning(id)) throw new SessionError(409, "a cleanup after this session is still running");
    return session;
  }

  /** The ended session's worktree, removed when it is safe — and never while another session runs in it. */
  private async removeSessionWorktree(session: ChangeSession): Promise<Removable> {
    if (this.runningInFolder(session.worktreePath).some((s) => s.id !== session.id)) return RUNNING_HERE;
    const repo = this.deps.getConfig().repos.find((r) => r.id === session.repoId);
    const removed = repo ? await removeWorktree(repo.path, session.worktreePath, await this.isMerged(repo.path, session)) : { removable: false, reason: "the repository is no longer configured" };
    this.forgetWorktrees();
    return removed;
  }

  private async isMerged(repoPath: string, session: ChangeSession): Promise<boolean> {
    return (await readWorkStatus(repoPath, session.worktreePath)).work.state === "merged";
  }

  /** Read now, not from the list's cache: the end-session dialog warns on the strength of it. */
  async worktreeStatus(id: string): Promise<Removable & { work: WorkStatus }> {
    const session = this.get(id);
    if (isChangeless(session)) throw new SessionError(409, notAChange(session));
    const repo = this.deps.getConfig().repos.find((r) => r.id === session.repoId);
    const work: WorkStatus = repo ? (await readWorkStatus(repo.path, session.worktreePath)).work : { state: "missing" };
    if (session.adopted) return { ...NOT_OURS, work };
    return { ...(await checkWorktreeRemovable(session.worktreePath, work.state === "merged")), work };
  }

  async remove(id: string): Promise<void> {
    const session = this.get(id);
    if (session.state === "running") throw new SessionError(409, "close the session first");
    if (this.cleanups.isRunning(id)) throw new SessionError(409, "a cleanup after this session is still running");
    await this.store.delete(id);
    this.sessions.delete(id);
    this.live.delete(id);
  }

  /**
   * Dashboard shutdown: terminals cannot outlive it, so every agent is ended and its output tail kept. Each agent gets
   * the hang-up and up to `KILL_GRACE_MS` to exit; every survivor is then killed and given one more second (design
   * D3), because the process exits right after this returns and the terminal's own `SIGKILL` timer would never fire.
   */
  async shutdown(): Promise<void> {
    const running = this.list().filter((s) => s.state === "running");
    const procs: TerminalProcess[] = [];
    for (const session of running) {
      const live = this.live.get(session.id);
      const proc = live?.proc;
      if (live) live.proc = undefined; // the exit handler must not overwrite the reason
      if (!proc) continue;
      proc.kill();
      procs.push(proc);
    }
    const exitedWithin = (proc: TerminalProcess, ms: number) =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        void proc.exited.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    const graceful = await Promise.all(procs.map((proc) => exitedWithin(proc, KILL_GRACE_MS)));
    const forced = procs.filter((_, i) => !graceful[i]);
    for (const proc of forced) proc.forceKill();
    const gone = await Promise.all(forced.map((proc) => exitedWithin(proc, FORCED_EXIT_WAIT_MS)));
    forced.forEach((proc, i) => {
      if (!gone[i]) console.error(`agent process ${proc.pid} is still running after SIGKILL`);
    });
    await Promise.all(running.map((session) => this.end(session, null, "the dashboard was stopped while this session was running")));
    // Nothing of ours may still be writing once shutdown has returned (the caller may remove the directory next) —
    // including an `end` an exit handler started, whose writes are queued only as it goes.
    await Promise.all(this.ending.values());
    await this.store.idle();
  }

  /**
   * Bookkeeping nobody waits for (the timestamp of the latest output, a recorded action). It is best effort: a failed
   * write must not surface as an unhandled rejection, which would take the whole dashboard down over a timestamp.
   * Anything that matters is saved by a caller that awaits `touch` and sees the error.
   */
  private touchLater(session: Session): void {
    void this.touch(session).catch(() => undefined);
  }

  private async touch(session: Session): Promise<void> {
    session.updatedAt = new Date().toISOString();
    await this.store.saveMeta(session);
  }
}
