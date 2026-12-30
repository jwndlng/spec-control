import { realpath } from "node:fs/promises";
import { ACTIVITY_KINDS, AUTO_FETCH_SECONDS, repoAgentEnabled, type ActivityKind, isChangeless, UNCOMMITTED_LISTED } from "../shared/types.ts";
import { availableName } from "../shared/nameHints.ts";
import { isChangeDirName } from "../shared/changeNames.ts";
import { labelKey } from "../shared/labels.ts";
import { withAutoFetch, withPrTitleConvention, withRepoAgent } from "../shared/repoSettings.ts";
import { normalizeCustomCommands } from "../shared/customCommands.ts";
import { MAX_PAGE, type ActivityLog, type PageQuery } from "./activity/log.ts";
import { isTimeZone, pageEvents } from "../shared/activity.ts";
import type { AutoFetchSeconds, BranchDeleteRequest, CleanupSelection, Config, DiscoverResult, PullBlockingFile, PullRequest, PullRequestsResponse, PullResult, RepoPullRequests, PullResolve, RepoConfig, RepoSnapshot, ScanTriggerResult, SharedConfigApplyResult, SharedConfigAssignment, SharedConfigPreview, Session, StaleCleanupRequest, StaleCleanupResult, UpdateStatus } from "../shared/types.ts";
import type { AutoFetcher } from "./autoFetch.ts";
import { applyCleanup, applyStaleCleanup, CleanupBusyError, deleteBranch, isBranchName, previewBranchDelete, previewCleanup, previewStaleCleanup, StaleCleanupError, type StaleScope } from "./cleanup.ts";
import { changeDirFor, listArtifactFiles, readArtifactFile } from "./artifacts.ts";
import { consoleFolderProblem } from "./sessions/consoleFolder.ts";
import { createWorkspaceFolder, type FolderPickerContext, FolderPickerBusyError, folderPickerContext, markSetupDone, pickFolder, setupState } from "./setup.ts";
import { NewFolderError } from "./newFolder.ts";
import { ConfigValidationError, configRevision, newRepoConfig, updateConfig, validateConfig, validateIgnorePaths, validateScanRoots } from "./config.ts";
import { createChange } from "./createChange.ts";
import { createProject, CreateProjectError } from "./createProject.ts";
import { deleteChangeFiles, DismissError, previewDeleteFiles } from "./dismissChange.ts";
import { currentIdentity, dismissIdentity, isDismissed, listDismissals, restoreIdentity } from "./dismissalStore.ts";
import { discoverRepos } from "./discover.ts";
import { environmentReport } from "./environment.ts";
import { confirmIntegration, confirmPendingIntegrations, startIntegration } from "./integration.ts";
import { githubRepoFromRemote, listGithubRepos } from "./gh.ts";
import { originUrl } from "./git.ts";
import { GithubClones } from "./githubClone.ts";
import { isGithubOwner } from "../shared/github.ts";
import { MAX_BLOCKING_FILES, PullBusyError, pullAll, pullRepository, resolvePullRepository } from "./pull.ts";
import { Issues } from "./issues.ts";
import { PullRequests, type RepoTarget } from "./pullRequests.ts";
import type { Scanner } from "./scanner.ts";
import type { LifecycleDeliveryMonitor } from "./lifecycleDelivery.ts";
import { applyTo, EMPTY_SHARED_CONFIG, loadSharedConfig, previewDigest, previewFor, SharedConfigValidationError, saveSharedConfig } from "./sharedConfig.ts";
import { SessionError, type SessionManager } from "./sessions/manager.ts";
import { CHANGE_NAME, LocalRepoSource } from "./source.ts";
import { sessionHints } from "./staleChanges.ts";
import { frameworkById } from "./frameworks/registry.ts";
import type { KeepAwake } from "./keepAwake.ts";
import type { UpdateChecker } from "./updateCheck.ts";
import { VERSION } from "./version.ts";
import { canonicalPath, gitExecutable } from "./paths.ts";
import { resolvePermissionPolicy } from "./sessions/permissionResolver.ts";
import { permissionAdapters } from "./sessions/permissionAdapters.ts";
import { PROTECTED_COMMANDS } from "./sessions/protectedCommands.ts";
import { confirmTask } from "./taskConfirmation.ts";

export interface AppState {
  config: Config;
  scanner: Scanner;
  /** Absent in contexts that never run agent sessions (some tests); the routes then answer 403. */
  sessions?: SessionManager;
  /** Managed lifecycle observations and their persisted delivery records. */
  lifecycleDelivery?: LifecycleDeliveryMonitor;
  /** History for the Activity view. Absent in contexts that record none; the endpoint then answers with an empty feed. */
  activity?: ActivityLog;
  /** Cached pull-request lists; created on first use, so a state without one still serves the endpoints. */
  pullRequests?: PullRequests;
  /** Issue queries in flight; created on first use. Holds no list between requests. */
  issues?: Issues;
  /** The auto-fetch schedule. Absent in contexts that never fetch on their own (tests, unless they bring one). */
  autoFetcher?: AutoFetcher;
  /** The update check (openspec/specs/update-notice). Absent in contexts that never check; the endpoints then report it off. */
  updateChecker?: UpdateChecker;
  /** Keep-awake for busy agent sessions. Absent in contexts that never hold the machine awake (most tests). */
  keepAwake?: KeepAwake;
  /** Where the setup's folder dialog is looked up; absent means this machine's. Tests point it at a fake picker. */
  folderPicker?: FolderPickerContext;
  /** Clones of Add from GitHub since the dashboard started; created on first use, kept in memory only. */
  githubClones?: GithubClones;
}

/** The part of Bun's server object the handler needs: upgrading the terminal request to a WebSocket. */
export interface ServerLike {
  upgrade(req: Request, options: { data: unknown }): boolean;
}

export interface AppOptions {
  state: AppState;
  /** The built single-page UI; served for every non-API path. */
  indexHtml: string;
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

/** A response whose body is the saved config, with its revision as `ETag` so a later `PUT` can name it in `If-Match`. */
function configJson(config: Config): Response {
  return new Response(JSON.stringify(config), { headers: { ...JSON_HEADERS, etag: configRevision(config) } });
}

/**
 * `GET /api/version`: what a program on the port has to answer to be taken for a Spec Control (the desktop app asks
 * before it starts or attaches to a server). Reads nothing and starts nothing, so it is safe to answer while starting.
 */
function versionResponse(req: Request): Response | undefined {
  if ((req.method === "GET" || req.method === "HEAD") && new URL(req.url).pathname === "/api/version") return json({ name: "spec-control", version: VERSION });
  return undefined;
}

/** The refusal of a request addressed to a name other than loopback, under `/api/` as JSON and as plain text elsewhere. */
function hostRefusalResponse(req: Request, pathname: string): Response | undefined {
  const refusal = hostRefusal(req);
  if (!refusal) return undefined;
  return pathname.startsWith("/api/") ? json({ error: refusal }, 403) : new Response(refusal, { status: 403 });
}

/** What the server answers before the scanner and sessions are ready: its version, and "starting" for everything else. */
export function startingFetchHandler(req: Request): Response {
  return hostRefusalResponse(req, new URL(req.url).pathname) ?? versionResponse(req) ?? new Response("Spec Control is starting", { status: 503, headers: { "retry-after": "1" } });
}

function enabledIds(config: Config): string {
  return config.repos.filter((r) => r.enabled).map((r) => r.id).sort().join(",");
}

async function putConfig(state: AppState, req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  let next: Config;
  try {
    next = validateConfig(body);
  } catch (err) {
    if (err instanceof ConfigValidationError) return json({ error: err.message, issues: err.issues }, 400);
    throw err;
  }
  // Checked on save only (loading must survive a folder deleted since); opening the console checks it again.
  const consoleProblem = next.agentSessions.consoleDir ? consoleFolderProblem(next.agentSessions.consoleDir, next) : undefined;
  if (consoleProblem) return json({ error: `invalid config: agentSessions.consoleDir: ${consoleProblem}`, issues: [`agentSessions.consoleDir: ${consoleProblem}`] }, 400);
  // Compared inside the serialised write, against the config the previous write left: a client that saw an older
  // revision would undo whatever was saved since, so it gets the current config back to rebase on. No `If-Match`
  // (a command-line client) applies the body as before.
  const ifMatch = req.headers.get("if-match");
  let stale: Config | undefined;
  // `setup` is the server's, not the client's: a Settings tab holding an older copy can neither end nor restart setup.
  let written: Awaited<ReturnType<typeof updateConfig>>;
  try {
    written = await updateConfig(state, (current) => {
      if (ifMatch !== null && ifMatch !== configRevision(current)) {
        stale = current;
        return undefined;
      }
      return { ...next, setup: current.setup };
    });
  } catch (err) {
    // The id check against the config it replaces runs inside the write: an id re-pointed at another directory.
    if (err instanceof ConfigValidationError) return json({ error: err.message, issues: err.issues }, 400);
    throw err;
  }
  const { previous, saved } = written;
  if (stale) return new Response(JSON.stringify({ error: "the configuration was changed elsewhere since it was read", config: stale }), { status: 412, headers: { ...JSON_HEADERS, etag: configRevision(stale) } });
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** What every config write starts: a fresh `origin` lookup, and a scan when the interval or the enabled set changed. */
function afterConfigChange(state: AppState, previous: Config): void {
  // A repository may have been added, removed or re-pointed: look its `origin` up again when it is next projected.
  state.pullRequests?.forgetOrigins();
  // An auto-fetch setting, or the set of enabled repositories, may have changed: re-arm at once, without fetching.
  state.autoFetcher?.plan();
  // Check for new versions may have been turned off (cancel the planned check at once) or on (plan the next one).
  state.updateChecker?.plan();
  // Keep awake may have been switched off (release at once) or on (hold at once if a session is busy).
  state.keepAwake?.evaluate();
  if (state.config.pollIntervalSeconds !== previous.pollIntervalSeconds) {
    state.scanner.start(); // reschedules and kicks off a scan
  } else if (enabledIds(state.config) !== enabledIds(previous)) {
    state.scanner.trigger();
  }
}

/** A tracking request's `path`, absolute after `~` expansion and canonical; `undefined` when it is not one. */
function requestedPath(body: Record<string, unknown>): string | undefined {
  if (typeof body.path !== "string" || !body.path.trim()) return undefined;
  try {
    return validateIgnorePaths([body.path])[0];
  } catch {
    return undefined;
  }
}

const NOT_A_CANDIDATE = "this folder is not a repository discovery offers for tracking";

/**
 * Enable on the projects overview: re-enables a configured repository, or adds one that discovery over the saved roots
 * and ignore paths offers as a candidate — nothing the user could not have seen there. Only the dashboard's config is
 * written.
 */
async function postTrackRepo(state: AppState, req: Request): Promise<Response> {
  const path = requestedPath(await readJson(req));
  if (!path) return json({ error: "path must be an absolute path" }, 400);
  // By directory, not by id: a repository keeps its id after its folder's spelling changed (repo-discovery).
  const configured = (repos: RepoConfig[]) => repos.find((r) => canonicalPath(r.path) === path);
  // Slow and read-only, so it runs before the write is queued; the write re-checks only what can change meanwhile.
  const candidate = configured(state.config.repos)
    ? undefined
    : (await discoverRepos(state.config.repos, state.config.scanRoots, state.config.ignorePaths, state.githubClones?.runningPaths())).candidates.find((c) => c.path === path);
  const { previous, saved } = await updateConfig(state, (current) => {
    const existing = configured(current.repos);
    if (existing) return { ...current, repos: current.repos.map((r) => (r === existing ? { ...r, enabled: true } : r)) };
    if (!candidate) throw new TrackingError(404, NOT_A_CANDIDATE);
    const repo = newRepoConfig(
      candidate.path,
      true,
      current.repos.map((r) => r.id),
    );
    const named = {
      ...repo,
      name: availableName(
        repo,
        current.repos.map((r) => r.name),
      ),
    };
    return { ...current, repos: [...current.repos, named].sort((x, y) => x.path.localeCompare(y.path)) };
  });
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** Enable and Disable of a configured repository; its name and everything else stay. */
async function postRepoEnabled(state: AppState, req: Request, id: string): Promise<Response> {
  const { enabled } = await readJson(req);
  if (typeof enabled !== "boolean") return json({ error: "enabled must be true or false" }, 400);
  const { previous, saved } = await updateConfig(state, (current) => {
    if (!current.repos.some((r) => r.id === id)) throw new TrackingError(404, "repository not found");
    return { ...current, repos: current.repos.map((r) => (r.id === id ? { ...r, enabled } : r)) };
  });
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** Ignore on the projects overview: one more ignore path. Configured repositories are untouched, as ever. */
async function postIgnorePath(state: AppState, req: Request): Promise<Response> {
  const path = requestedPath(await readJson(req));
  if (!path) return json({ error: "path must be an absolute path" }, 400);
  const { previous, saved } = await updateConfig(state, (current) =>
    current.ignorePaths.includes(path) ? undefined : { ...current, ignorePaths: [...current.ignorePaths, path] },
  );
  afterConfigChange(state, previous);
  return configJson(saved);
}

/**
 * One configured repository changed by `change`, under the serialised writer. The repository is looked up in the
 * config as the previous write left it, so a request racing a Forget gets a 404 instead of bringing the entry back.
 */
async function updateRepo(state: AppState, id: string, change: (repo: RepoConfig) => RepoConfig | undefined): Promise<Response> {
  const { previous, saved } = await updateConfig(state, (current) => {
    const repo = current.repos.find((r) => r.id === id);
    if (!repo) throw new TrackingError(404, "repository not found");
    const next = change(repo);
    return next === undefined ? undefined : { ...current, repos: current.repos.map((r) => (r.id === id ? next : r)) };
  });
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** Rename on the projects overview. Display only: the id, the path and every other setting stay. */
async function postRepoName(state: AppState, req: Request, id: string): Promise<Response> {
  const { name } = await readJson(req);
  if (typeof name !== "string" || !name.trim()) return json({ error: "name must not be empty" }, 400);
  return updateRepo(state, id, (repo) => ({ ...repo, name: name.trim() }));
}

/**
 * The project's agent-session toggle and agent picker on the overview. A repository without agent settings is included
 * (`repoAgentEnabled`), so the first change starts from `{ enabled: true }`; `agentId: null` means the default agent.
 */
async function postRepoAgent(state: AppState, req: Request, id: string): Promise<Response> {
  const body = await readJson(req);
  const { enabled, agentId, autoMergeDocs, permissionProfile, allowedCommands } = body;
  if (enabled === undefined && agentId === undefined && autoMergeDocs === undefined && permissionProfile === undefined && allowedCommands === undefined) return json({ error: "send enabled, agentId, autoMergeDocs, permissionProfile or allowedCommands" }, 400);
  if (enabled !== undefined && typeof enabled !== "boolean") return json({ error: "enabled must be true or false" }, 400);
  if (agentId !== undefined && agentId !== null && typeof agentId !== "string") return json({ error: "agentId must be an agent id or null" }, 400);
  if (autoMergeDocs !== undefined && typeof autoMergeDocs !== "boolean") return json({ error: "autoMergeDocs must be true or false" }, 400);
  if (permissionProfile !== undefined && permissionProfile !== null && (typeof permissionProfile !== "string" || !["minimum", "less-friction", "full-automation"].includes(permissionProfile))) return json({ error: "permissionProfile must be a valid profile or null" }, 400);
  const normalizedCommands = allowedCommands === undefined ? undefined : normalizeCustomCommands(allowedCommands);
  if (normalizedCommands?.error) return json({ error: normalizedCommands.error }, 400);
  return updateRepo(state, id, (repo) => {
    if (typeof agentId === "string" && !state.config.agentSessions.agents.some((a) => a.id === agentId)) throw new TrackingError(400, `unknown agent ${agentId}`);
    return withRepoAgent(repo, { enabled, agentId, autoMergeDocs, permissionProfile: permissionProfile as import("../shared/types.ts").AgentPermissionProfileId | null | undefined, allowedCommands: allowedCommands === undefined ? undefined : normalizedCommands?.commands ?? [] });
  });
}

async function postChangeAgent(state: AppState, req: Request, id: string, change: string): Promise<Response> {
  if (!CHANGE_NAME.test(change)) return json({ error: "invalid change name" }, 400);
  const body = await readJson(req);
  if (!Object.hasOwn(body, "agentId")) return json({ error: "send agentId" }, 400);
  const { agentId } = body;
  if (agentId !== null && typeof agentId !== "string") return json({ error: "agentId must be an agent id or null" }, 400);
  const snapshot = state.scanner.snapshot;
  const active = snapshot.repos.find((repo) => repo.id === id)?.changes.some((item) => item.name === change && !item.archived);
  if (!active) return json({ error: "active change not found" }, 404);
  const configuredRepo = state.config.repos.find((repo) => repo.id === id);
  if (!configuredRepo) return json({ error: "repository not found" }, 404);
  if (!state.config.agentSessions.enabled || !repoAgentEnabled(configuredRepo)) return json({ error: "agent sessions are disabled for this repository" }, 403);
  const { saved } = await updateConfig(state, (current) => {
    const index = current.repos.findIndex((repo) => repo.id === id);
    if (index < 0) throw new TrackingError(404, "repository not found");
    const repo = current.repos[index];
    if (!current.agentSessions.enabled || !repoAgentEnabled(repo)) throw new TrackingError(403, "agent sessions are disabled for this repository");
    if (typeof agentId === "string" && !current.agentSessions.agents.some((agent) => agent.id === agentId)) throw new TrackingError(400, `unknown agent ${agentId}`);
    const currentActive = state.scanner.snapshot.repos.find((item) => item.id === id)?.changes.filter((item) => !item.archived).map((item) => item.name) ?? [];
    if (!currentActive.includes(change)) throw new TrackingError(404, "active change not found");
    const overrides = Object.fromEntries(Object.entries(repo.agent?.changeAgents ?? {}).filter(([name]) => currentActive.includes(name)));
    if (agentId === null) delete overrides[change]; else overrides[change] = agentId;
    const agent = { enabled: repo.agent?.enabled ?? true, ...repo.agent };
    if (Object.keys(overrides).length) agent.changeAgents = overrides; else delete agent.changeAgents;
    const repos = [...current.repos];
    repos[index] = { ...repo, agent };
    return { ...current, repos };
  });
  return configJson(saved);
}

async function getAgentPermissions(state: AppState, id: string, url: URL): Promise<Response> {
  const repo = state.config.repos.find((item) => item.id === id);
  if (!repo) return json({ error: "repository not found" }, 404);
  if (!state.config.agentSessions.enabled || !repoAgentEnabled(repo)) return json({ error: "agent sessions are disabled for this repository" }, 403);
  const change = url.searchParams.get("change") ?? undefined;
  if (change && !state.scanner.snapshot.repos.find((item) => item.id === id)?.changes.some((item) => item.name === change && !item.archived)) return json({ error: "change not found" }, 404);
  const policy = resolvePermissionPolicy(state.config, id, change);
  const agents = state.config.agentSessions.agents;
  const requestedAgent = url.searchParams.get("agent");
  const selected = requestedAgent ? agents.filter((agent) => agent.id === requestedAgent) : agents;
  if (requestedAgent && !selected.length) return json({ error: "agent not found" }, 404);
  const capabilityMatrix = [
    { agentId: "claude", toolFiltering: "Command pattern allow/deny", workspaceIsolation: "Worktree directory", remoteGit: "Command allowlist", unattended: "Permission mode" },
    { agentId: "codex", toolFiltering: "Workspace-level sandbox", workspaceIsolation: "Workspace sandbox", remoteGit: "Approval gated", unattended: "Approval mode" },
    { agentId: "agy", toolFiltering: "Session settings", workspaceIsolation: "Worktree directory", remoteGit: "Session tool permissions", unattended: "Mode setting" },
  ];
  return json({ effectiveProfile: policy.profile, effectivePolicy: policy, agentPreview: Object.fromEntries(selected.map((agent) => [agent.id, permissionAdapters.resolve(agent.id).preview(agent, policy)])), protectedCommands: PROTECTED_COMMANDS, capabilityMatrix, limitations: [...new Set(selected.flatMap((agent) => permissionAdapters.resolve(agent.id).preview(agent, policy).limitations))], securityNotice: "Running tests, linters, and build scripts executes repository code." });
}

function lifecycleDeliveryJson(record: import("../shared/types.ts").LifecycleDeliveryRecord): Record<string, unknown> {
  return {
    id: record.id,
    phase: record.phase,
    revision: record.revision,
    state: record.state,
    branch: record.branch,
    ...(record.head ? { head: record.head } : {}),
    ...(record.pullRequestNumber ? { pullRequestNumber: record.pullRequestNumber } : {}),
    ...(record.pullRequestUrl ? { pullRequestUrl: record.pullRequestUrl } : {}),
    ...(record.blocker ? { blocker: record.blocker } : {}),
    recovery: record.recovery,
    attempts: record.attempts,
    updatedAt: record.updatedAt,
    ...(record.retryAt ? { retryAt: record.retryAt } : {}),
  };
}

async function lifecycleDeliveryRoute(state: AppState, req: Request, repoId: string, change: string): Promise<Response> {
  if (!CHANGE_NAME.test(change)) return json({ error: "invalid change name" }, 400);
  const repo = state.config.repos.find((item) => item.id === repoId);
  if (!repo?.enabled) return json({ error: "unknown or disabled repository" }, 404);
  if (!state.config.agentSessions.enabled || !repoAgentEnabled(repo)) return json({ error: "agent sessions are disabled for this repository" }, 403);
  const monitor = state.lifecycleDelivery;
  if (!monitor) return json({ error: "lifecycle delivery is not available" }, 503);
  if (req.method === "GET") return json({ deliveries: monitor.list(repoId, change).map(lifecycleDeliveryJson) });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
  const body = await readJson(req);
  if (Object.keys(body).length !== 1 || typeof body.checkpointId !== "string" || !/^[a-f0-9]{64}$/.test(body.checkpointId)) return json({ error: "send a server-issued checkpointId" }, 400);
  const retried = await monitor.retry(body.checkpointId, repoId, change);
  if (!retried) return json({ error: "checkpoint is obsolete", deliveries: monitor.list(repoId, change).map(lifecycleDeliveryJson) }, 409);
  return json({ delivery: lifecycleDeliveryJson(retried) });
}

async function postChangePermissionProfile(state: AppState, req: Request, id: string, change: string): Promise<Response> {
  if (!CHANGE_NAME.test(change)) return json({ error: "invalid change name" }, 400);
  const repo = state.config.repos.find((item) => item.id === id);
  if (!repo) return json({ error: "repository not found" }, 404);
  if (!state.config.agentSessions.enabled || !repoAgentEnabled(repo)) return json({ error: "agent sessions are disabled for this repository" }, 403);
  if (!state.scanner.snapshot.repos.find((item) => item.id === id)?.changes.some((item) => item.name === change && !item.archived)) return json({ error: "active change not found" }, 404);
  const body = await readJson(req);
  const value = body.permissionProfile;
  if (!Object.hasOwn(body, "permissionProfile") || (value !== null && (typeof value !== "string" || !["minimum", "less-friction", "full-automation"].includes(value)))) return json({ error: "permissionProfile must be a valid profile or null" }, 400);
  const { saved } = await updateConfig(state, (current) => ({ ...current, repos: current.repos.map((item) => {
    if (item.id !== id) return item;
    const overrides = { ...(item.agentOverrides ?? {}) };
    if (value === null) { if (overrides[change]) { const { permissionProfile: _profile, ...rest } = overrides[change]; if (Object.keys(rest).length) overrides[change] = rest; else delete overrides[change]; } }
    else overrides[change] = { ...overrides[change], permissionProfile: value as import("../shared/types.ts").AgentPermissionProfileId };
    return { ...item, ...(Object.keys(overrides).length ? { agentOverrides: overrides } : { agentOverrides: undefined }) };
  }) }));
  return configJson(saved);
}

/** The project's PR titles picker on the overview: `conventional-commits` sets the convention, `null` removes the key. */
async function postRepoPrTitleConvention(state: AppState, req: Request, id: string): Promise<Response> {
  const { convention } = await readJson(req);
  if (convention !== null && convention !== "conventional-commits") return json({ error: "convention must be conventional-commits or null" }, 400);
  return updateRepo(state, id, (repo) => withPrTitleConvention(repo, convention));
}

/**
 * The project's Auto fetch drop-down on the overview, in seconds: an offered interval sets it, `0` saves Off, and the
 * default (every minute) removes the key, so a configuration only records a departure from the default.
 */
async function postRepoAutoFetch(state: AppState, req: Request, id: string): Promise<Response> {
  const { seconds } = await readJson(req);
  if (seconds !== 0 && !AUTO_FETCH_SECONDS.includes(seconds as AutoFetchSeconds)) return json({ error: `seconds must be one of ${AUTO_FETCH_SECONDS.join(", ")} or 0 for off` }, 400);
  return updateRepo(state, id, (repo) => withAutoFetch(repo, seconds as AutoFetchSeconds | 0));
}

/** The project's labels dialog on the overview: either list replaced, an empty one removed, validated as in a `PUT`. */
async function postRepoLabels(state: AppState, req: Request, id: string): Promise<Response> {
  const body = await readJson(req);
  const lists = (["labels", "hiddenLabels"] as const).filter((key) => body[key] !== undefined);
  if (lists.length === 0) return json({ error: "send labels or hiddenLabels" }, 400);
  for (const key of lists) {
    const value = body[key];
    if (!Array.isArray(value) || value.some((l) => typeof l !== "string")) return json({ error: `${key} must be a list of labels` }, 400);
  }
  return updateRepo(state, id, (repo) => {
    const next: RepoConfig = { ...repo };
    for (const key of lists) {
      const value = body[key] as string[];
      if (value.length) next[key] = value;
      else delete next[key];
    }
    return next;
  });
}

/**
 * A label's colour, chosen in a project's labels dialog and shared by every repository: `hue: null` is Auto and removes
 * the entry, and the last removal drops the key, so a config never gains an empty map. The label rules are the schema's.
 */
async function postLabelColor(state: AppState, req: Request): Promise<Response> {
  const { label, hue } = await readJson(req);
  if (typeof label !== "string") return json({ error: "label must be a string" }, 400);
  if (hue !== null && !(Number.isInteger(hue) && (hue as number) >= 0 && (hue as number) <= 359)) return json({ error: "hue must be null or a whole number from 0 to 359" }, 400);
  const key = labelKey(label.trim());
  const { previous, saved } = await updateConfig(state, (current) => {
    const colors = { ...current.labelColors };
    if (hue === null) {
      if (!Object.hasOwn(colors, key)) return undefined;
      delete colors[key];
    } else colors[key] = hue as number;
    const { labelColors: _, ...rest } = current;
    return Object.keys(colors).length ? { ...rest, labelColors: colors } : rest;
  });
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** "Don't show this warning again" in the Fast-forward dialog, and its way back: one setting, saved at once. */
async function postFastForwardWarning(state: AppState, req: Request): Promise<Response> {
  const { show } = await readJson(req);
  if (typeof show !== "boolean") return json({ error: "show must be true or false" }, 400);
  const { previous, saved } = await updateConfig(state, (current) => ({ ...current, agentSessions: { ...current.agentSessions, confirmFastForward: show } }));
  afterConfigChange(state, previous);
  return configJson(saved);
}

/** Forget on the overview: only a repository the user disabled, so a stale tab cannot drop one still managed. */
async function postRepoForget(state: AppState, id: string): Promise<Response> {
  const { previous, saved } = await updateConfig(state, (current) => {
    const repo = current.repos.find((r) => r.id === id);
    if (!repo) throw new TrackingError(404, "repository not found");
    if (repo.enabled) throw new TrackingError(409, "disable the repository before forgetting it");
    return { ...current, repos: current.repos.filter((r) => r.id !== id) };
  });
  afterConfigChange(state, previous);
  return configJson(saved);
}

class TrackingError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The refusals of the tracking routes as responses: a malformed body, an unknown repository, a path not offered. */
async function tracking(route: () => Promise<Response>): Promise<Response> {
  try {
    return await route();
  } catch (err) {
    if (err instanceof TrackingError || err instanceof SessionError) return json({ error: err.message }, err.status);
    if (err instanceof ConfigValidationError) return json({ error: err.message, issues: err.issues }, 400);
    throw err;
  }
}

/**
 * Read-only: walks the roots and honours the ignore paths from the body (the UI's unsaved draft) or, where the body
 * has none, the saved ones. Never touches `state.config`.
 */
async function postDiscover(state: AppState, req: Request): Promise<Response> {
  let roots = state.config.scanRoots;
  let ignorePaths = state.config.ignorePaths;
  const text = await req.text();
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const draft = body as { scanRoots?: unknown; ignorePaths?: unknown } | null;
    try {
      if (draft?.scanRoots !== undefined) roots = validateScanRoots(draft.scanRoots);
      if (draft?.ignorePaths !== undefined) ignorePaths = validateIgnorePaths(draft.ignorePaths);
    } catch (err) {
      if (err instanceof ConfigValidationError) return json({ error: err.message, issues: err.issues }, 400);
      throw err;
    }
  }
  // A marker written while an agent was still going is noticed here: the folder becomes a tracked repository rather
  // than being offered again. Read-only towards repositories; the only write is to the dashboard's own config.
  await confirmPendingIntegrations(state);
  const result: DiscoverResult = await discoverRepos(state.config.repos, roots, ignorePaths, state.githubClones?.runningPaths());
  return json(result);
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    throw new SessionError(400, "body must be JSON");
  }
}

/**
 * The terminal WebSocket is the most sensitive endpoint: whoever holds it types into an agent on this machine.
 * A WebSocket handshake is a GET that browsers allow cross-origin and that carries no preflight, so the JSON guard
 * does not apply; instead the handshake must carry the dashboard's own Origin (browsers always send one and pages
 * cannot forge it) and address a loopback host name (DNS rebinding).
 */
export function webSocketRefusal(req: Request): string | undefined {
  const url = new URL(req.url);
  const host = hostRefusal(req);
  if (host) return host;
  if (req.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return "cross-site requests are not allowed";
  const origin = req.headers.get("origin");
  const from = origin && URL.canParse(origin) ? new URL(origin) : undefined;
  if (!(from?.protocol === "http:" && LOOPBACK_HOSTS.has(from.hostname) && from.port === url.port)) return "origin is not the dashboard";
  return undefined;
}

export interface TerminalSocketData {
  sessionId: string;
  detach?: () => void;
}

/** Minimal shape of Bun's ServerWebSocket that the handlers use. */
interface TerminalSocket {
  data: TerminalSocketData;
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
}

/**
 * Wire format: server → client binary frames are raw terminal output (first the scrollback), and one text frame
 * `{"type":"exit"}` when the process ends; client → server text frames are `{"type":"input","data":…}` (keystrokes,
 * passed on unobserved), `{"type":"resize","cols":…,"rows":…}` and `{"type":"submit","data":…}` — text sent on the
 * user's behalf, answered to that socket with `{"type":"submitted","ok":…}` (`false`: typed, but Enter was withheld).
 */
export function createWebSocketHandlers(state: AppState) {
  return {
    async open(ws: TerminalSocket) {
      const sessions = state.sessions;
      if (!sessions) return ws.close(1011, "agent sessions are not available");
      try {
        const { scrollback, detach } = await sessions.attach(ws.data.sessionId, (chunk) => {
          if (chunk.length === 0) ws.send(JSON.stringify({ type: "exit" }));
          else ws.send(chunk);
        });
        ws.data.detach = detach;
        if (scrollback.length > 0) ws.send(scrollback);
        if (sessions.get(ws.data.sessionId).state !== "running") ws.send(JSON.stringify({ type: "exit" }));
      } catch {
        ws.close(1008, "unknown session");
      }
    },
    message(ws: TerminalSocket, message: string | Uint8Array) {
      if (typeof message !== "string" || !state.sessions) return;
      let parsed: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }
      if (parsed.type === "input" && typeof parsed.data === "string") state.sessions.write(ws.data.sessionId, parsed.data);
      else if (parsed.type === "submit") {
        const answer = (ok: boolean) => ws.send(JSON.stringify({ type: "submitted", ok }));
        try {
          state.sessions.submit(ws.data.sessionId, parsed.data).then(
            (result) => answer(result.submitted),
            () => answer(false),
          );
        } catch {
          answer(false); // not running, or not plain text
        }
      }
      else if (parsed.type === "resize" && typeof parsed.cols === "number" && typeof parsed.rows === "number") state.sessions.resize(ws.data.sessionId, parsed.cols, parsed.rows);
    },
    close(ws: TerminalSocket) {
      ws.data.detach?.();
    },
  };
}

/** Opens the main console, or returns the one that is running. Mutating, so the same-origin guard has run already. */
async function consoleRoute(state: AppState): Promise<Response> {
  if (!state.sessions) return json({ error: "agent sessions are not available" }, 403);
  try {
    const { session, created } = await state.sessions.openConsole();
    return json(session, created ? 201 : 200);
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
}

/**
 * Opens a tracked project's console, or returns the one running for it — or the integration session still running in
 * its folder, which is the agent that set the project up. Mutating, so the same-origin guard has run already.
 */
async function projectConsoleRoute(state: AppState, repoId: string): Promise<Response> {
  if (!state.sessions) return json({ error: "agent sessions are not available" }, 403);
  try {
    const { session, created } = await state.sessions.openProjectConsole(repoId);
    return json(session, created ? 201 : 200);
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
}

/** Starts an integration session for one integratable repository, or returns the one running for it. Mutating. */
async function integrationRoute(state: AppState, req: Request): Promise<Response> {
  if (!state.sessions) return json({ error: "agent sessions are not available" }, 403);
  try {
    const { session, created } = await startIntegration(state, await readJson(req));
    return json(session, created ? 201 : 200);
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
}

/** New project (project-creation spec): one folder in a workspace root, `git init`, then an integration session. */
async function projectRoute(state: AppState, req: Request): Promise<Response> {
  try {
    return json(await createProject(state, await readJson(req)), 201);
  } catch (err) {
    if (err instanceof CreateProjectError || err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

async function sessionRoutes(state: AppState, req: Request, url: URL, server?: ServerLike): Promise<Response> {
  const sessions = state.sessions;
  if (!sessions) return json({ error: "agent sessions are not available" }, 403);
  const [, , , id, sub] = url.pathname.split("/"); // /api/sessions/<id>/<sub>
  try {
    if (!id) {
      if (req.method === "GET") {
        await sessions.readReports(); // what the agents reported, as fresh as this request
        state.keepAwake?.evaluate(); // with those same reports
        return json({
          sessions: sessions.list(),
          handoffs: sessions.handoffs(),
          agents: sessions.agents(),
          presets: sessions.presets(),
          worktrees: await sessions.worktrees(),
          editor: sessions.editor(),
          ...(state.keepAwake ? { keepAwake: state.keepAwake.status() } : {}),
        });
      }
      if (req.method === "POST") {
        const body = await readJson(req);
        if (body.finishChecks === true) {
          if (typeof body.repoId !== "string" || typeof body.change !== "string") return json({ error: "invalid repository or change" }, 400);
          return json(await sessions.finishChecks(body.repoId, body.change, await cachedPullRequests(state, body.repoId)));
        }
        // Ending the proposal session first is an explicit yes or no, never something merely truthy.
        if (body.endProposal !== undefined && typeof body.endProposal !== "boolean") return json({ error: "endProposal must be a boolean" }, 400);
        if (body.confirmEndRunning !== undefined && typeof body.confirmEndRunning !== "boolean") return json({ error: "confirmEndRunning must be a boolean" }, 400);
        if (body.consoleMode !== undefined && body.consoleMode !== "continue" && body.consoleMode !== "fresh") {
          return json({ error: 'consoleMode must be "continue" or "fresh"' }, 400);
        }
        // Resolve conflicts reads the repository's cached pull-request list — never a query — and nothing else does.
        return json(await sessions.open(body, body.resolveConflicts === true ? await cachedPullRequests(state, body.repoId) : undefined), 201);
      }
    } else if (!sub) {
      if (req.method === "GET") return json(sessions.get(id));
      if (req.method === "DELETE") {
        await sessions.remove(id);
        return json({ deleted: true });
      }
    } else if (req.method === "GET" && sub === "terminal") {
      sessions.get(id); // 404 before upgrading
      const refusal = webSocketRefusal(req);
      if (refusal) return json({ error: refusal }, 403);
      // After a successful upgrade Bun expects no response at all; the signature stays `Response` for every other caller.
      if (server?.upgrade(req, { data: { sessionId: id } satisfies TerminalSocketData })) return undefined as unknown as Response;
      return json({ error: "expected a WebSocket upgrade" }, 426);
    } else if (req.method === "GET" && sub === "worktree") {
      return json(await sessions.worktreeStatus(id));
    } else if (req.method === "POST") {
      if (sub === "resume") return json(await sessions.resume(id));
      if (sub === "confirm-phase-complete") {
        const body = await readJson(req);
        if (typeof body.actionId !== "string") return json({ error: "send the current managed actionId" }, 400);
        return json(await sessions.confirmPhaseComplete(id, body.actionId));
      }
      if (sub === "accept-unresolved-archive") {
        const body = await readJson(req);
        if (typeof body.actionId !== "string") return json({ error: "send the current managed actionId" }, 400);
        return json(await sessions.acceptUnresolvedArchive(id, body.actionId));
      }
      if (sub === "editor") return json(await sessions.openEditor(id));
      if (sub === "ship") {
        const body = req.body ? await readJson(req) : {};
        if (body.finishTasks !== undefined && typeof body.finishTasks !== "boolean") return json({ error: "finishTasks must be a boolean" }, 400);
        if (body.confirmAllTasks !== undefined && typeof body.confirmAllTasks !== "boolean") return json({ error: "confirmAllTasks must be a boolean" }, 400);
        if (body.confirmation !== undefined && typeof body.confirmation !== "string") return json({ error: "confirmation must be a preview token" }, 400);
        const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
        return json(await sessions.ship(id, { ...body, title }));
      }
      if (sub === "resolve-conflicts") return json(await sessions.resolveConflicts(id, await cachedPullRequests(state, sessions.get(id).repoId)));
      if (sub === "merge") {
        const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
        const proposal = body.proposal === true;
        return json(await sessions.merge(id, lastGoodPullRequests(state, sessions.get(id)), { proposal }));
      }
      if (sub === "prompt") return json(await sessions.prompt(id, await readJson(req)));
      if (sub === "close") {
        const body = await readJson(req);
        // `background`: the end-session dialog's way — answered once the agent has ended, the removal carried on after it.
        if (body.removeWorktree === true && body.background === true) return json(await sessions.closeInBackground(id), 202);
        return json(await sessions.close(id, { removeWorktree: body.removeWorktree === true }));
      }
    }
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
  return json({ error: "not found" }, 404);
}

async function getSharedConfig(): Promise<Response> {
  return json((await loadSharedConfig()) ?? EMPTY_SHARED_CONFIG);
}

/** Saving never writes to a repository; it only makes the next scan report which repositories are out of date. */
async function putSharedConfig(state: AppState, req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  try {
    const saved = await saveSharedConfig(body);
    state.scanner.trigger();
    return json(saved);
  } catch (err) {
    if (err instanceof SharedConfigValidationError) return json({ error: err.message, issues: err.issues }, 400);
    throw err;
  }
}

interface Selection {
  repoId: string;
  /** Undefined when the id is not an enabled repository of the dashboard config, or its framework has no shared config. */
  repo?: RepoConfig;
  /** Why the repository is refused when `repo` is undefined. */
  refusal: string;
  profileIds: string[];
  /** The preview's digest the request sent back, if any; apply refuses without a matching one. */
  digest?: string;
}

/**
 * Resolves the requested assignments against the enabled repositories of the dashboard config. A request only ever
 * names ids; the path that preview and apply touch always comes from the config.
 */
async function selection(state: AppState, req: Request): Promise<Selection[] | Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "body must be JSON" }, 400);
  }
  const assignments = (body as { assignments?: unknown } | null)?.assignments;
  const valid = (a: unknown): a is SharedConfigAssignment =>
    typeof a === "object" && a !== null && typeof (a as SharedConfigAssignment).repoId === "string" && Array.isArray((a as SharedConfigAssignment).profileIds) && (a as SharedConfigAssignment).profileIds.every((id) => typeof id === "string") && ((a as SharedConfigAssignment).digest === undefined || typeof (a as SharedConfigAssignment).digest === "string");
  if (!Array.isArray(assignments) || !assignments.every(valid)) return json({ error: "assignments must be a list of { repoId, profileIds, digest? }" }, 400);
  const enabled = new Map(state.config.repos.filter((r) => r.enabled).map((r) => [r.id, r]));
  const byRepo = new Map(assignments.map((a) => [a.repoId, a])); // last one wins for a repeated repository
  // Shared profiles live in a framework's own config file; a repository whose framework has none is not offered them.
  const framework = new Map(state.scanner.snapshot.repos.map((r) => [r.id, frameworkById(r.framework)]));
  return [...byRepo.values()].map((a) => {
    const repo = enabled.get(a.repoId);
    if (repo && framework.has(a.repoId) && !framework.get(a.repoId)?.sharedConfigFile) return { repoId: a.repoId, repo: undefined, profileIds: a.profileIds, digest: a.digest, refusal: NO_SHARED_CONFIG };
    return { repoId: a.repoId, repo, profileIds: a.profileIds, digest: a.digest, refusal: NOT_TRACKED };
  });
}

const NOT_TRACKED = "not an enabled repository in the dashboard config";
const NO_SHARED_CONFIG = "this repository's spec framework has no config file for shared profiles";

async function postSharedConfigPreview(state: AppState, req: Request): Promise<Response> {
  const selected = await selection(state, req);
  if (selected instanceof Response) return selected;
  const shared = (await loadSharedConfig()) ?? EMPTY_SHARED_CONFIG;
  const previews: SharedConfigPreview[] = [];
  for (const { repoId, repo, profileIds, refusal } of selected) {
    previews.push(repo ? await previewFor(repo, shared, profileIds) : { repoId, current: { unreadable: true, applied: [] }, before: "", after: "", digest: previewDigest("", ""), refusal });
  }
  return json({ previews });
}

/** The one API route that writes to tracked repositories: only `openspec/config.yaml`, only its managed sections. */
async function postSharedConfigApply(state: AppState, req: Request): Promise<Response> {
  const selected = await selection(state, req);
  if (selected instanceof Response) return selected;
  const shared = (await loadSharedConfig()) ?? EMPTY_SHARED_CONFIG;
  const results: SharedConfigApplyResult[] = [];
  for (const { repoId, repo, profileIds, digest, refusal } of selected) {
    results.push(repo ? await applyTo(repo, shared, profileIds, digest) : { repoId, result: "refused", reason: refusal });
  }
  state.scanner.trigger();
  return json({ results });
}

const ARTIFACT_ROUTE = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/(artifacts|file)$/;
const CONFIRM_TASK_ROUTE = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/tasks\/confirm$/;
const FILE_ERROR_STATUS = { "bad-path": 400, "not-found": 404, "too-large": 413 } as const;

/**
 * Read-only artifact list and single-file read for the change detail view. The request names a repository id, a
 * change name and a relative path; the directory always comes from the config and `listChanges()`.
 */
async function artifactRoutes(state: AppState, url: URL, match: RegExpExecArray): Promise<Response> {
  let repoId: string;
  let changeName: string;
  try {
    repoId = decodeURIComponent(match[1]);
    changeName = decodeURIComponent(match[2]);
  } catch {
    return json({ error: "malformed URL encoding" }, 400);
  }
  const repo = state.config.repos.find((r) => r.enabled && r.id === repoId);
  if (!repo) return json({ error: NOT_TRACKED }, 404);
  // The board shows a change's leading copy, which may live in a linked worktree: read where the scanner read. The
  // checkout path is the scanner's (from `git worktree list`), never the request's.
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repo.id);
  const checkout = scanned?.changes.find((c) => c.name === changeName)?.checkout;
  const source = new LocalRepoSource(checkout && !checkout.isMain ? checkout.path : repo.path);
  // The module the scan read the repository with; one that is no longer registered has no changes to offer.
  const framework = frameworkById(scanned?.framework);
  if (!framework) return json({ error: "unknown change" }, 404);
  const found = await changeDirFor(source, changeName, framework);
  if (!found.ok) return found.reason === "invalid-name" ? json({ error: "invalid change name" }, 400) : json({ error: "unknown change" }, 404);
  if (match[3] === "artifacts") return json(await listArtifactFiles(source, repo.id, found.entry, framework));
  const result = await readArtifactFile(source, found.entry.dir, url.searchParams.get("path"));
  return result.ok ? json(result.file) : json({ error: result.message }, FILE_ERROR_STATUS[result.reason]);
}

/** Explicitly changes one awaiting marker in the active change's framework-provided task file. */
async function postConfirmTask(state: AppState, req: Request, match: RegExpExecArray): Promise<Response> {
  let repoId: string;
  let changeName: string;
  try { repoId = decodeURIComponent(match[1]); changeName = decodeURIComponent(match[2]); }
  catch { return json({ error: "malformed URL encoding" }, 400); }
  const repo = state.config.repos.find((r) => r.enabled && r.id === repoId);
  if (!repo) return json({ error: NOT_TRACKED }, 404);
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repoId);
  if (!scanned?.ok) return json({ error: "repository has not been successfully scanned" }, 409);
  let body: unknown;
  try { body = await req.json(); } catch { return json({ error: "body must be JSON" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "body must be an object" }, 400);
  const { expectedText, lineNumber } = body as Record<string, unknown>;
  if (typeof expectedText !== "string" || Buffer.byteLength(expectedText) > 1024 * 1024 || !Number.isSafeInteger(lineNumber) || (lineNumber as number) < 1) return json({ error: "expectedText and a positive lineNumber are required" }, 400);
  const framework = frameworkById(scanned.framework);
  if (!framework) return json({ error: "unknown change" }, 404);
  const checkout = scanned.changes.find((c) => c.name === changeName)?.checkout;
  const source = new LocalRepoSource(checkout && !checkout.isMain ? checkout.path : repo.path);
  const found = await changeDirFor(source, changeName, framework);
  if (!found.ok) return found.reason === "invalid-name" ? json({ error: "invalid change name" }, 400) : json({ error: "unknown change" }, 404);
  if (found.entry.archived) return json({ error: "archived changes cannot be confirmed" }, 409);
  const outputs = await framework.readChangeOutputs(source, await framework.readProject(source), found.entry);
  if (!outputs.tasksPath) return json({ error: "this change has no task file" }, 409);
  const result = await confirmTask(outputs.tasksPath, source.path, found.entry.dir, expectedText, lineNumber as number);
  if (result !== "ok") return json({ error: "the task file changed or this task is no longer awaiting confirmation; refresh and try again" }, 409);
  state.scanner.trigger();
  return json({ confirmed: true });
}

/**
 * The one API route that writes into a tracked repository outside `openspec/config.yaml`: creates
 * `openspec/changes/<name>/` with its schema marker and, if given, `prompt.md`, `depends-on.yaml` and `issue.yaml`, then stages that
 * directory. Refused
 * for any reason means nothing was written and no git was run; the create itself is atomic (exclusive-create), so
 * two concurrent requests cannot both succeed. A staging failure is reported (`staged: false`), never a failure.
 */
async function postCreateChange(state: AppState, req: Request, repoId: string): Promise<Response> {
  const repo = state.config.repos.find((r) => r.id === repoId);
  if (!repo) return json({ error: "unknown repository" }, 404);
  if (!repo.enabled) return json({ error: "repository is disabled" }, 409);
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repoId);
  if (!scanned?.ok) return json({ error: "repository has not been successfully scanned" }, 409);
  let body: Record<string, unknown>;
  try {
    body = await readJson(req);
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
  const name = body.name;
  const prompt = body.prompt;
  if (typeof name !== "string") return json({ error: "name must be a string" }, 400);
  if (prompt !== undefined && prompt !== null && typeof prompt !== "string") return json({ error: "prompt must be a string" }, 400);
  const framework = frameworkById(scanned.framework);
  if (!framework) return json({ error: "repository has not been successfully scanned" }, 409);
  const result = await createChange(repo.path, name, typeof prompt === "string" ? prompt : undefined, body.dependsOn, body.issue, framework);
  if (!result.ok) {
    const status = result.reason === "invalid-name" || result.reason === "invalid-prompt" || result.reason === "invalid-dependencies" || result.reason === "invalid-issue" ? 400 : result.reason === "not-writable" || result.reason === "not-on-github" || result.reason === "no-openspec-dir" || result.reason === "linked-path" || result.reason === "duplicate-active" || result.reason === "duplicate-archived" ? 409 : 500;
    return json({ error: result.message }, status);
  }
  state.scanner.trigger();
  return json({ name: result.name, staged: result.staged }, 201);
}

/** A repository a change may be dismissed from: configured, enabled, successfully scanned; git is not required. */
function dismissTarget(state: AppState, repoId: string, name: string): { repo: RepoConfig; scanned: RepoSnapshot } | Response {
  const repo = state.config.repos.find((r) => r.id === repoId);
  if (!repo) return json({ error: "unknown repository" }, 404);
  if (!repo.enabled) return json({ error: "repository is disabled" }, 409);
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repoId);
  if (!scanned?.ok) return json({ error: "repository has not been successfully scanned" }, 409);
  if (!isChangeDirName(name)) return json({ error: "invalid change name" }, 400);
  return { repo, scanned };
}

/** Read-only reversible dismissal preview resolved from the active scan. */
async function getDismiss(state: AppState, repoId: string, name: string): Promise<Response> {
  const target = dismissTarget(state, repoId, name);
  if (target instanceof Response) return target;
  const change = target.scanned.changes.find((c) => c.name === name && !c.archived);
  if (!change) return json({ error: `there is no active change named "${name}"` }, 404);
  const copies = [change.checkout, ...(change.otherCheckouts ?? [])].filter((c) => c !== undefined).map((c) => ({ path: c.path, ...(c.branch ? { branch: c.branch } : {}) }));
  return json({ repoId, name, identity: await currentIdentity(repoId, name, change.created), ...(change.created ? { created: change.created } : {}), copies, message: "This hides the change from the board. Its files stay in every checkout, and any running agent continues." });
}

/** Persists only the confirmed logical identity; it never writes to a project or ends an agent. */
async function postDismiss(state: AppState, req: Request, repoId: string, name: string): Promise<Response> {
  const target = dismissTarget(state, repoId, name);
  if (target instanceof Response) return target;
  try {
    const body = await readJson(req);
    if (typeof body.identity !== "string" || !body.identity) return json({ error: "dismissal is reversible; expected { identity: string }" }, 400);
    const change = target.scanned.changes.find((c) => c.name === name && !c.archived);
    if (!change) return json({ error: "unknown active change" }, 404);
    const actual = await currentIdentity(repoId, name, change.created);
    if (actual !== body.identity) return json({ error: "the change identity changed; refresh and try again" }, 409);
    const record = await dismissIdentity(repoId, name, change.created, body.identity);
    return json({ name, identity: record.identity, dismissed: true });
  } catch (err) {
    if (err instanceof DismissError) return json({ error: err.message }, err.status);
    if (err instanceof SessionError) return json({ error: err.message }, err.status);
    if (err instanceof Error && err.message.includes("identity changed")) return json({ error: err.message }, 409);
    throw err;
  }
}

async function getDismissedChanges(state: AppState, repoId: string): Promise<Response> {
  const repo = state.config.repos.find((r) => r.id === repoId);
  if (!repo) return json({ error: "unknown repository" }, 404);
  if (!repo.enabled) return json({ error: "repository is disabled" }, 409);
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repoId);
  if (!scanned?.ok) return json({ error: "repository has not been successfully scanned" }, 409);
  const records = await listDismissals(repoId);
  const active = scanned.changes.filter((c) => !c.archived);
  const visible = [];
  for (const change of active) {
    if (!await isDismissed(repoId, change.name, change.created)) continue;
    const identity = await currentIdentity(repoId, change.name, change.created);
    const record = records.find((r) => r.name === change.name && r.identity === identity) ?? records.find((r) => r.name === change.name);
    visible.push({ repoId, name: change.name, identity, ...(change.created ? { created: change.created } : {}), dismissedAt: record?.dismissedAt ?? "" });
  }
  return json({ changes: visible });
}

async function postRestore(state: AppState, req: Request, repoId: string, name: string): Promise<Response> {
  const repo = state.config.repos.find((r) => r.enabled && r.id === repoId);
  if (!repo) return json({ error: "unknown repository or repository is disabled" }, 404);
  if (!isChangeDirName(name)) return json({ error: "invalid change name" }, 400);
  let body: Record<string, unknown>;
  try { body = await readJson(req); } catch (err) { return json({ error: err instanceof Error ? err.message : "body must be JSON" }, 400); }
  if (typeof body.identity !== "string" || !body.identity) return json({ error: "expected { identity: string }" }, 400);
  await restoreIdentity(repoId, name, body.identity);
  return json({ name, identity: body.identity, dismissed: false });
}

async function getDeleteFiles(state: AppState, repoId: string, name: string): Promise<Response> {
  const target = dismissTarget(state, repoId, name);
  if (target instanceof Response) return target;
  try { return json(await previewDeleteFiles(target.repo, target.scanned, name)); }
  catch (err) { if (err instanceof DismissError) return json({ error: err.message }, err.status); throw err; }
}

async function postDeleteFiles(state: AppState, req: Request, repoId: string, name: string): Promise<Response> {
  const target = dismissTarget(state, repoId, name);
  if (target instanceof Response) return target;
  try {
    const body = await readJson(req);
    if (typeof body.fingerprint !== "string" || !body.fingerprint) return json({ error: "expected { fingerprint: string }" }, 400);
    const sessions = state.sessions;
    const result = await deleteChangeFiles(target.repo, target.scanned, name, body.fingerprint, () => sessions?.hasOpenSession(repoId, name) ?? false);
    state.scanner.trigger();
    return json(result);
  } catch (err) {
    if (err instanceof DismissError) return json({ error: err.message }, err.status);
    if (err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/**
 * Repositories the pull action may run in: tracked, scanned without error, and git. The path comes from the config —
 * a request only ever names an id.
 */
function pullable(state: AppState): RepoConfig[] {
  const scanned = new Map(state.scanner.snapshot.repos.map((r) => [r.id, r]));
  return state.config.repos.filter((r) => r.enabled && scanned.get(r.id)?.ok === true && scanned.get(r.id)?.isGit === true);
}

const BLOB_ID = /^[0-9a-f]{40,64}$/;
const MAX_PATH_LENGTH = 1024;

/** A repository-relative path that can only mean one file inside the repository. */
function safeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_PATH_LENGTH) return false;
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function blockingFile(value: unknown): PullBlockingFile | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { path, kind, differs, incoming, staged, worktree } = value as Record<string, unknown>;
  if (!safeRelativePath(path)) return undefined;
  if (kind !== "leftover" && kind !== "local-work") return undefined;
  if (differs !== undefined && typeof differs !== "boolean") return undefined;
  for (const id of [incoming, staged, worktree]) if (id !== undefined && !(typeof id === "string" && BLOB_ID.test(id))) return undefined;
  return { path, kind, differs: differs as boolean | undefined, incoming: incoming as string | undefined, staged: staged as string | undefined, worktree: worktree as string | undefined };
}

/**
 * Shape only. Whether these paths really are unchanged change leftovers is decided by the pull action itself, which
 * re-determines all of it: nothing here is trusted beyond being a well-formed claim.
 */
function pullResolve(value: unknown): PullResolve | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { upstream, files } = value as Record<string, unknown>;
  if (typeof upstream !== "string" || !BLOB_ID.test(upstream)) return undefined;
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_BLOCKING_FILES) return undefined;
  const parsed = files.map(blockingFile);
  if (parsed.some((f) => f === undefined)) return undefined;
  const paths = new Set(parsed.map((f) => (f as PullBlockingFile).path));
  if (paths.size !== parsed.length) return undefined;
  return { upstream, files: parsed as PullBlockingFile[] };
}

/**
 * The one route that contacts a remote and updates a main checkout — and only because the user asked for it. With a
 * `resolve` body it runs Resolve and pull instead, which fetches nothing and removes only what it re-proves.
 */
async function postPull(state: AppState, req: Request, repoId: string): Promise<Response> {
  const repo = pullable(state).find((r) => r.id === repoId);
  if (!repo) return json({ error: "not a tracked, successfully scanned git repository" }, 404);
  // A plain pull still posts nothing at all, so an empty body is not an error.
  const text = await req.text();
  let resolve: PullResolve | undefined;
  if (text.trim() !== "") {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const claim = typeof body === "object" && body !== null ? (body as Record<string, unknown>).resolve : undefined;
    if (claim !== undefined) {
      resolve = pullResolve(claim);
      if (!resolve) return json({ error: "resolve must name an upstream commit and the blocking files exactly as they were offered" }, 400);
    }
  }
  try {
    const result = resolve ? await resolvePullRepository(repo, resolve) : await pullRepository(repo);
    afterFetch(state, [result]);
    return json(result);
  } catch (err) {
    if (err instanceof PullBusyError) return json({ error: err.message }, 409);
    throw err;
  }
}

/** After a pull: it is the repositories' latest fetch, and a moved base can turn a work status into `merged`. */
function afterFetch(state: AppState, results: PullResult[]): void {
  for (const result of results) state.autoFetcher?.notePull(result);
  state.sessions?.forgetWorktrees();
  state.scanner.trigger();
}

async function postPullAll(state: AppState): Promise<Response> {
  const results = await pullAll(pullable(state));
  afterFetch(state, results);
  return json({ results });
}

/** The repository cleanup is offered for, or the response refusing it — decided before any git runs. */
function cleanupTarget(state: AppState, repoId: string): RepoConfig | Response {
  const repo = state.config.repos.find((r) => r.id === repoId);
  if (!repo) return json({ error: "unknown repository" }, 404);
  if (!pullable(state).includes(repo)) return json({ error: "not a tracked, successfully scanned git repository" }, 409);
  return repo;
}

const MAX_CLEANUP_ITEMS = 1000;

/** Shape only: whether each item is the repository's own and still safe is decided by the cleanup itself. */
function cleanupSelection(body: Record<string, unknown>): CleanupSelection | undefined {
  const { worktrees, prune, branches } = body;
  if (!Array.isArray(worktrees) || !worktrees.every((w) => typeof w === "string")) return undefined;
  if (typeof prune !== "boolean") return undefined;
  if (!Array.isArray(branches) || !branches.every((b) => typeof b?.name === "string" && typeof b.commit === "string" && /^[0-9a-f]{40,64}$/.test(b.commit))) return undefined;
  if (worktrees.length + branches.length > MAX_CLEANUP_ITEMS) return undefined;
  return { worktrees, prune, branches: branches.map((b) => ({ name: b.name, commit: b.commit })) };
}

async function getCleanup(state: AppState, repoId: string): Promise<Response> {
  const repo = cleanupTarget(state, repoId);
  if (repo instanceof Response) return repo;
  const evidence = (await pullRequestStore(state).list([{ id: repo.id, path: repo.path, isGit: true }])).repos[0];
  return json(await previewCleanup(repo, (await state.sessions?.runningWorktreePaths()) ?? new Set(), evidence));
}

/** Removes worktrees and deletes branches the user selected and confirmed; the only route that deletes a branch. */
async function postCleanup(state: AppState, req: Request, repoId: string): Promise<Response> {
  const repo = cleanupTarget(state, repoId);
  if (repo instanceof Response) return repo;
  try {
    const selection = cleanupSelection(await readJson(req));
    if (!selection) return json({ error: "expected { worktrees: string[], prune: boolean, branches: { name, commit }[] }" }, 400);
    const evidence = (await pullRequestStore(state).list([{ id: repo.id, path: repo.path, isGit: true }])).repos[0];
    const result = await applyCleanup(repo, selection, (await state.sessions?.runningWorktreePaths()) ?? new Set(), evidence);
    state.sessions?.forgetWorktrees();
    state.scanner.trigger();
    return json(result);
  } catch (err) {
    if (err instanceof CleanupBusyError) return json({ error: err.message }, 409);
    if (err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

const MAX_PATH = 4096;

/** Read-only: what deleting one linked worktree and its branch would lose (repository-cleanup). */
async function getBranchDelete(state: AppState, url: URL, repoId: string): Promise<Response> {
  const repo = cleanupTarget(state, repoId);
  if (repo instanceof Response) return repo;
  const path = url.searchParams.get("path");
  if (!path || path.length > MAX_PATH) return json({ error: "expected ?path=<worktree>" }, 400);
  return json(await previewBranchDelete(repo, path, (await state.sessions?.runningWorktreePaths()) ?? new Set()));
}

/** Shape only: whether the worktree is the repository's own and still what the user saw is decided by the deletion. */
function branchDeleteRequest(body: Record<string, unknown>): BranchDeleteRequest | undefined {
  const { path, branch, commit, statusDigest } = body;
  if (typeof path !== "string" || path === "" || path.length > MAX_PATH) return undefined;
  if (branch !== null && !isBranchName(branch)) return undefined;
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
  if (typeof statusDigest !== "string" || !/^[0-9a-f]{64}$/.test(statusDigest)) return undefined;
  return { path, branch, commit, statusDigest };
}

/** Deletes one confirmed worktree and its branch whatever they hold, after a backup; the other route that deletes a branch. */
async function postBranchDelete(state: AppState, req: Request, repoId: string): Promise<Response> {
  const repo = cleanupTarget(state, repoId);
  if (repo instanceof Response) return repo;
  try {
    const request = branchDeleteRequest(await readJson(req));
    if (!request) return json({ error: "expected { path: string, branch: string | null, commit: string, statusDigest: string }" }, 400);
    const result = await deleteBranch(repo, request, (await state.sessions?.runningWorktreePaths()) ?? new Set());
    if (result.outcome !== "refused") {
      state.sessions?.forgetWorktrees();
      state.scanner.trigger();
    }
    return json(result);
  } catch (err) {
    if (err instanceof CleanupBusyError) return json({ error: err.message }, 409);
    if (err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/** A repository and change a stale cleanup may run for: `cleanupTarget`'s rules, a valid name, the last scan's snapshot. */
async function staleTarget(state: AppState, repoId: string, name: string): Promise<{ repo: RepoConfig; scope: StaleScope } | Response> {
  const repo = cleanupTarget(state, repoId);
  if (repo instanceof Response) return repo;
  if (!isChangeDirName(name)) return json({ error: "invalid change name" }, 400);
  const scanned = state.scanner.snapshot.repos.find((r) => r.id === repoId);
  if (!scanned?.ok) return json({ error: "repository has not been successfully scanned" }, 409);
  const sessions = state.sessions?.list() ?? [];
  return { repo, scope: { scanned, hints: sessionHints(sessions, repoId), runningPaths: (await state.sessions?.runningWorktreePaths()) ?? new Set() } };
}

/**
 * Read-only: a stale change's leftovers, read afresh (stale-changes). `?ending=<session id>` judges that running
 * session's worktree as it will be once the session has ended, for the end-session dialog.
 */
async function getStaleCleanup(state: AppState, url: URL, repoId: string, name: string): Promise<Response> {
  const target = await staleTarget(state, repoId, name);
  if (target instanceof Response) return target;
  let ending: string | undefined;
  const endingId = url.searchParams.get("ending");
  if (endingId !== null) {
    const session = state.sessions?.list().find((s) => s.id === endingId);
    if (!session || isChangeless(session) || session.repoId !== repoId || session.change !== name || session.state !== "running" || session.inPlace) {
      return json({ error: "not a running worktree session of this change" }, 400);
    }
    ending = await realpath(session.worktreePath).catch(() => session.worktreePath);
  }
  try {
    return json(await previewStaleCleanup(target.repo, target.scope, name, ending));
  } catch (err) {
    if (err instanceof StaleCleanupError) return json({ error: err.message }, err.status);
    throw err;
  }
}

const COMMIT = /^[0-9a-f]{40,64}$/;

/** Shape only: whether each item is a current stale leftover and still what the user saw is decided by the cleanup. */
function staleCleanupRequest(body: Record<string, unknown>): StaleCleanupRequest | undefined {
  const { worktrees, branches, mainCheckout, acknowledged } = body;
  if (typeof acknowledged !== "boolean") return undefined;
  if (!Array.isArray(worktrees) || worktrees.length > MAX_CLEANUP_ITEMS) return undefined;
  for (const w of worktrees) {
    if (typeof w?.path !== "string" || w.path === "" || w.path.length > MAX_PATH) return undefined;
    if (w.branch !== null && !isBranchName(w.branch)) return undefined;
    if (typeof w.commit !== "string" || !COMMIT.test(w.commit)) return undefined;
    if (!Array.isArray(w.uncommitted) || w.uncommitted.length > UNCOMMITTED_LISTED || !w.uncommitted.every((p: unknown) => typeof p === "string")) return undefined;
  }
  if (!Array.isArray(branches) || branches.length > MAX_CLEANUP_ITEMS) return undefined;
  if (!branches.every((b) => isBranchName(b?.name) && typeof b.commit === "string" && COMMIT.test(b.commit))) return undefined;
  if (mainCheckout !== null) {
    const files = (mainCheckout as { files?: unknown } | undefined)?.files;
    if (!Array.isArray(files) || files.length > MAX_CLEANUP_ITEMS) return undefined;
    if (!files.every((f) => typeof f?.path === "string" && f.path !== "" && f.path.length <= MAX_PATH && typeof f.hash === "string" && COMMIT.test(f.hash))) return undefined;
  }
  return {
    worktrees: worktrees.map((w) => ({ path: w.path, branch: w.branch, commit: w.commit, uncommitted: w.uncommitted })),
    branches: branches.map((b) => ({ name: b.name, commit: b.commit })),
    mainCheckout: mainCheckout === null ? null : { files: (mainCheckout as { files: { path: string; hash: string }[] }).files.map((f) => ({ path: f.path, hash: f.hash })) },
    acknowledged,
  };
}

/**
 * The ended session a stale cleanup is carried on for in the background (`session` in the body), if one is named: it
 * must be a worktree session of this very change. Undefined runs the cleanup within the request, as before.
 */
function backgroundSession(state: AppState, body: Record<string, unknown>, repoId: string, name: string): string | undefined | Response {
  if (body.session === undefined) return undefined;
  const session = typeof body.session === "string" ? state.sessions?.list().find((s) => s.id === body.session) : undefined;
  if (!session || isChangeless(session) || session.repoId !== repoId || session.change !== name || session.inPlace) {
    return json({ error: "not a worktree session of this change" }, 400);
  }
  return session.id;
}

/**
 * Cleans up the stale leftovers the user confirmed, each re-checked by the server; the third route that deletes a
 * branch. With `session`, it answers once the cleanup is recorded as pending on that ended session and runs on.
 */
async function postStaleCleanup(state: AppState, req: Request, repoId: string, name: string): Promise<Response> {
  const target = await staleTarget(state, repoId, name);
  if (target instanceof Response) return target;
  try {
    const body = await readJson(req);
    const request = staleCleanupRequest(body);
    if (!request) {
      return json({ error: "expected { worktrees: [{ path, branch, commit, uncommitted }], branches: [{ name, commit }], mainCheckout: { files: [{ path, hash }] } | null, acknowledged: boolean }" }, 400);
    }
    const run = async (): Promise<StaleCleanupResult> => {
      // Read again when it runs: a background cleanup starts after its session ended, which changes what is running.
      const current = await staleTarget(state, repoId, name);
      if (current instanceof Response) return { repoId, name, items: [], refused: ((await current.json()) as { error: string }).error };
      const result = await applyStaleCleanup(current.repo, current.scope, name, request);
      if (result.items.some((i) => i.outcome !== "kept")) {
        state.sessions?.forgetWorktrees();
        state.scanner.trigger();
      }
      return result;
    };
    const sessionId = backgroundSession(state, body, repoId, name);
    if (sessionId instanceof Response) return sessionId;
    // From the end-session dialog: carried on after the answer, its outcome recorded on the ended session (cleanup-background).
    if (sessionId !== undefined && state.sessions) return json(await state.sessions.staleCleanupInBackground(sessionId, run), 202);
    return json(await run());
  } catch (err) {
    if (err instanceof CleanupBusyError) return json({ error: err.message }, 409);
    if (err instanceof StaleCleanupError) return json({ error: err.message }, err.status);
    if (err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/**
 * Pull requests are read for every enabled repository — a folder without git or without a GitHub `origin` is reported
 * as unavailable rather than left out. `isGit` comes from the scan, never from letting a git command fail.
 */
function pullRequestTargets(state: AppState): RepoTarget[] {
  const scanned = new Map(state.scanner.snapshot.repos.map((r) => [r.id, r]));
  return state.config.repos
    .filter((r) => r.enabled)
    .map((r) => ({
      id: r.id,
      path: r.path,
      isGit: scanned.get(r.id)?.isGit === true,
      ...(r.agent?.autoMergeDocs === true ? { autoMergeDocs: true } : {}),
      ...(state.config.agentSessions.enabled && r.agent?.enabled !== false ? { proposalDelivery: true } : {}),
    }));
}

function pullRequestStore(state: AppState): PullRequests {
  state.pullRequests ??= new PullRequests();
  return state.pullRequests;
}

/** Read-only: the cache as it is. Starts no process and contacts nothing. */
async function getPullRequests(state: AppState): Promise<Response> {
  return json(await pullRequestStore(state).list(pullRequestTargets(state)));
}

/**
 * The only route besides the pull action that reaches a network, and only because the user opened or refreshed a
 * pull-request list, or an open board watches a pull request that is not ready yet. It runs read-only `gh` queries, writes to no repository and triggers no scan.
 */
async function postPullRequestsRefresh(state: AppState, req: Request): Promise<Response> {
  const body = await readJson(req);
  const targets = pullRequestTargets(state);
  const repoId = body.repoId;
  if (repoId !== undefined) {
    if (typeof repoId !== "string") return json({ error: "repoId must be a string" }, 400);
    if (!targets.some((t) => t.id === repoId)) return json({ error: "unknown or disabled repository" }, 404);
  }
  // The board's watch names the repositories it watches; each is checked exactly as a single `repoId` is.
  const repoIds = body.repoIds;
  if (repoIds !== undefined) {
    if (repoId !== undefined) return json({ error: "give either repoId or repoIds, not both" }, 400);
    if (!Array.isArray(repoIds) || !repoIds.every((r) => typeof r === "string")) return json({ error: "repoIds must be a list of strings" }, 400);
    if (!repoIds.every((r) => targets.some((t) => t.id === r))) return json({ error: "unknown or disabled repository" }, 404);
  }
  const response = await pullRequestStore(state).refresh(targets, { repoId: repoId as string | undefined, repoIds: repoIds as string[] | undefined, force: body.force === true });
  handOverCompletedQuery(state, response);
  return json(response);
}

/**
 * Lists a repository's open issues for the Import from issues dialog — the issue query of the issue-import spec. A POST
 * because it starts `gh`, which reaches GitHub; it is under the same-origin guard like every other POST, writes
 * nothing, keeps nothing and triggers no scan.
 */
async function postIssues(state: AppState, repoId: string): Promise<Response> {
  const target = pullRequestTargets(state).find((t) => t.id === repoId);
  if (!target) return json({ error: "unknown or disabled repository" }, 404);
  state.issues ??= new Issues();
  return json(await state.issues.list(target));
}

/**
 * A completed query is what ends an eligible session whose pull request merged (auto-end-session), and what hands
 * a ready docs-only pull request to its agent to merge (agent-merges-docs-prs D4): handed to the session manager after
 * `gh` has finished, never waited for, and never a reason to query. Only lists that are good right now count — a failed
 * one is the last good list, which says nothing new. The two cannot act on one pull request: one needs it merged, the
 * other open.
 */
function handOverCompletedQuery(state: AppState, response: PullRequestsResponse): void {
  const sessions = state.sessions;
  if (!sessions) return;
  for (const repo of response.repos) {
    if (repo.status !== "ok") continue;
    void sessions.endMergedSessions(repo.repoId, repo.pullRequests).catch((err) => console.warn("could not end a session whose pull request merged:", err instanceof Error ? err.message : err));
    void sessions.requestReadyMerges(repo.repoId, repo.pullRequests).catch((err) => console.warn("could not hand a ready pull request to its agent:", err instanceof Error ? err.message : err));
  }
}

export async function refreshRepoPullRequests(state: AppState, repoId: string): Promise<void> {
  const store = pullRequestStore(state);
  const targets = pullRequestTargets(state);
  const resp = await store.refresh(targets, { repoId, force: true });
  handOverCompletedQuery(state, resp);
}

export async function listRepoPullRequests(state: AppState, repoId: string): Promise<readonly PullRequest[]> {
  const store = pullRequestStore(state);
  const targets = pullRequestTargets(state);
  const resp = await store.list(targets);
  return resp.repos.find((r) => r.repoId === repoId)?.pullRequests ?? [];
}

/** What the Merge action reads its pull request from: the server's last good list, never anything in the request. */
/**
 * One repository's pull-request list as the cache has it, with when it was fetched, for Resolve conflicts. Starts no
 * `gh` and contacts nothing: at most the read-only `origin` lookup the list view makes too. Undefined without a cache.
 */
async function cachedPullRequests(state: AppState, repoId: unknown): Promise<RepoPullRequests | undefined> {
  const target = typeof repoId === "string" ? pullRequestTargets(state).find((t) => t.id === repoId) : undefined;
  if (!target) return undefined;
  const list = (await pullRequestStore(state).list([target])).repos[0];
  return list?.fetchedAt ? list : undefined;
}

function lastGoodPullRequests(state: AppState, session: Session): readonly PullRequest[] {
  const target = session.repoId === undefined ? undefined : pullRequestTargets(state).find((t) => t.id === session.repoId);
  return (target && state.pullRequests?.lastGood(target)) ?? [];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Every request, whatever its method or path, must be addressed to a loopback name: a page on another name that the
 * attacker rebinds to 127.0.0.1 (DNS rebinding) is same-origin with its own requests and could read every answer.
 * Bun builds `req.url` from the `Host` header, and `URL` lower-cases the name. The port is not compared: a rebound
 * page necessarily uses ours. Returns the reason for a refusal, or undefined when the request may proceed.
 */
export function hostRefusal(req: Request): string | undefined {
  if (!LOOPBACK_HOSTS.has(new URL(req.url).hostname)) return "request must be addressed to a loopback host name";
  return undefined;
}

/**
 * Loopback binding does not stop a web page open in the same browser from posting to us, so every non-GET API
 * request must look like it came from our own UI (or a deliberate command-line client):
 * - JSON content type: anything else is sendable by a plain form or a no-preflight `fetch`; JSON forces a CORS
 *   preflight, which we never approve.
 * - Addressed to a loopback name: defeats DNS rebinding, where an attacker's hostname resolves to 127.0.0.1 and
 *   `Origin` and `Host` would otherwise agree with each other.
 * - `Origin`, when the browser sends one, is that same loopback origin.
 * Returns the reason for a refusal, or undefined when the request may proceed.
 */
export function crossSiteRefusal(req: Request): string | undefined {
  const url = new URL(req.url);
  const host = hostRefusal(req);
  if (host) return host;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return "content-type must be application/json";
  if (req.headers.get("sec-fetch-site")?.toLowerCase() === "cross-site") return "cross-site requests are not allowed";
  const origin = req.headers.get("origin");
  if (origin !== null) {
    // "null" (sandboxed frames, file://) and junk do not parse and are refused like any foreign origin
    const from = URL.canParse(origin) ? new URL(origin) : undefined;
    const own = from?.protocol === "http:" && LOOPBACK_HOSTS.has(from.hostname) && from.port === url.port;
    if (!own) return "origin is not the dashboard";
  }
  return undefined;
}

/** Read-only; the feed is history and never an input to anything else. */
function getActivity(state: AppState, url: URL): Response {
  const params = url.searchParams;
  const list = (name: string) => (params.get(name) ?? "").split(",").filter(Boolean);
  const query: PageQuery = {};
  if (params.has("limit")) {
    const limit = Number(params.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) return json({ error: `limit must be an integer between 1 and ${MAX_PAGE}` }, 400);
    query.limit = limit;
  }
  const kinds = list("kinds");
  const unknown = kinds.filter((k) => !ACTIVITY_KINDS.includes(k as ActivityKind));
  if (unknown.length > 0) return json({ error: `unknown kind: ${unknown.join(", ")}` }, 400);
  query.kinds = kinds as ActivityKind[];
  query.repos = list("repos");
  if (params.has("before")) query.before = params.get("before") ?? undefined;
  if (params.has("since")) query.since = params.get("since") ?? "";
  if (params.has("tz")) {
    const tz = params.get("tz") ?? "";
    if (!isTimeZone(tz)) return json({ error: `unknown time zone: ${tz}` }, 400);
    query.tz = tz;
  }
  return json(state.activity?.page(query) ?? pageEvents([], query));
}

/** Builds the `fetch` handler for Bun.serve (design.md D8). */
async function postWorktreeRemove(state: AppState, req: Request): Promise<Response> {
  if (!state.sessions) return json({ error: "agent sessions are not available" }, 403);
  try {
    return json(await state.sessions.removeWorktreeByName(await readJson(req)));
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
}

/** Open in editor for a session worktree (editor-launch): the browser names it, the server's list gives the folder. */
async function postWorktreeEditor(state: AppState, req: Request): Promise<Response> {
  if (!state.sessions) return json({ error: "agent sessions are not available" }, 403);
  try {
    return json(await state.sessions.openWorktreeEditor(await readJson(req)));
  } catch (err) {
    if (err instanceof SessionError) return json({ error: err.message, ...(err.handoff ? { handoff: err.handoff } : {}) }, err.status);
    throw err;
  }
}

/** What `GET /api/update` answers: the last check's outcome, without a request. Off where no checker runs. */
function updateStatus(state: AppState): UpdateStatus {
  return state.updateChecker?.status() ?? { enabled: false, current: VERSION, outcome: "never", available: false };
}

/** Check now: joins a check already running; refused while checks are off or the build is not a release. */
async function postUpdateCheck(state: AppState): Promise<Response> {
  const checker = state.updateChecker;
  if (!checker?.enabled()) return json({ error: "checking for new versions is turned off", ...updateStatus(state) }, 409);
  return json(await checker.check());
}

/** The setup's folder dialog (setup-wizard): waits for the user's choice; one dialog at a time. */
async function postSetupFolder(state: AppState): Promise<Response> {
  try {
    return json(await pickFolder(state.folderPicker ?? folderPickerContext()));
  } catch (err) {
    if (err instanceof FolderPickerBusyError) return json({ error: err.message }, 409);
    throw err;
  }
}

/** **Create folder** in the setup wizard's Workspace step: one empty folder; the configuration is saved by the wizard. */
async function postWorkspaceFolder(state: AppState, req: Request): Promise<Response> {
  try {
    return json({ path: await createWorkspaceFolder(state.config, (await readJson(req)).path) }, 201);
  } catch (err) {
    if (err instanceof NewFolderError || err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/**
 * The clone list, created on first use. A clone holding the project marker is tracked through the same serialised
 * write as an integration that worked — enabled, default name, scan — and nothing else about it is stored.
 */
function githubClones(state: AppState): GithubClones {
  state.githubClones ??= new GithubClones({
    config: () => state.config,
    track: async (path) => {
      const added = await confirmIntegration(state, path);
      if (added) {
        state.pullRequests?.forgetOrigins();
        state.autoFetcher?.plan();
      }
      return added;
    },
  });
  return state.githubClones;
}

/** Lower-cased `owner/name` of every configured repository whose `origin` is on github.com: those are "already added". */
async function addedGithubRepos(config: Config): Promise<Set<string>> {
  const origins = await Promise.all(config.repos.map((repo) => originUrl(repo.path).catch(() => undefined)));
  return new Set(origins.flatMap((url) => githubRepoFromRemote(url)?.toLowerCase() ?? []));
}

/**
 * Add from GitHub's list (github-repositories): one owner's repositories through the read-only `gh repo list`. A POST
 * because it starts `gh`, which reaches GitHub; it writes nothing, keeps nothing and triggers no scan.
 */
async function postGithubRepos(state: AppState, req: Request): Promise<Response> {
  const { owner } = await readJson(req);
  if (owner !== undefined && owner !== "" && !isGithubOwner(owner)) return json({ error: "the owner may only use letters, digits and single hyphens (at most 39 characters)" }, 400);
  return json(await listGithubRepos(owner || undefined, await addedGithubRepos(state.config)));
}

/** Clone on the user's confirmation: answers `202` once the folder exists, without waiting for git. */
async function postGithubClone(state: AppState, req: Request): Promise<Response> {
  try {
    return json(await githubClones(state).start(await readJson(req)), 202);
  } catch (err) {
    if (err instanceof NewFolderError || err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/** Cancel on the user's request: answers the entry once it is `cancelled`; `409` once it has an outcome. */
async function postGithubCloneCancel(state: AppState, req: Request): Promise<Response> {
  try {
    return json(await githubClones(state).cancel((await readJson(req)).id));
  } catch (err) {
    if (err instanceof NewFolderError || err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

async function postGithubCloneDismiss(state: AppState, req: Request): Promise<Response> {
  try {
    const clones = githubClones(state);
    clones.dismiss((await readJson(req)).id);
    return json({ clones: clones.list() });
  } catch (err) {
    if (err instanceof NewFolderError || err instanceof SessionError) return json({ error: err.message }, err.status);
    throw err;
  }
}

/**
 * What escapes a route, as a response: the refusals routes throw (`readJson`'s malformed body among them), a path
 * segment `decodeURIComponent` cannot decode, and anything else as a bare `500` with no internal detail.
 */
export function escapedErrorResponse(err: unknown): Response {
  if (err instanceof SessionError || err instanceof TrackingError) return json({ error: err.message }, err.status);
  if (err instanceof URIError) return json({ error: "malformed path" }, 400);
  console.error(err);
  return json({ error: "internal error" }, 500);
}

export function createFetchHandler(options: AppOptions): (req: Request, server?: ServerLike) => Promise<Response> {
  const route = routeRequest(options);
  return async (req, server) => {
    const url = new URL(req.url);
    // Before anything else: no route runs, no body is read and no process starts for a foreign name.
    const refusal = hostRefusalResponse(req, url.pathname);
    if (refusal) return refusal;
    try {
      return await route(req, url, server);
    } catch (err) {
      return escapedErrorResponse(err);
    }
  };
}

function routeRequest({ state, indexHtml }: AppOptions): (req: Request, url: URL, server?: ServerLike) => Promise<Response> {
  return async (req, url, server) => {
    const { pathname } = url;

    if (pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        const refusal = crossSiteRefusal(req);
        if (refusal) return json({ error: refusal }, 403);
      }
      const version = versionResponse(req);
      if (version) return version;
      if (pathname === "/api/sessions" || pathname.startsWith("/api/sessions/")) return sessionRoutes(state, req, url, server);
      if (pathname === "/api/console" && req.method === "POST") return consoleRoute(state);
      if (pathname === "/api/integrations" && req.method === "POST") return integrationRoute(state, req);
      if (pathname === "/api/projects" && req.method === "POST") return projectRoute(state, req);
      const artifactMatch = req.method === "GET" ? ARTIFACT_ROUTE.exec(pathname) : null;
      if (artifactMatch) return artifactRoutes(state, url, artifactMatch);
      const confirmTaskMatch = req.method === "POST" ? CONFIRM_TASK_ROUTE.exec(pathname) : null;
      if (confirmTaskMatch) return postConfirmTask(state, req, confirmTaskMatch);
      if (req.method === "POST" && pathname === "/api/worktrees/remove") return postWorktreeRemove(state, req);
      if (req.method === "POST" && pathname === "/api/worktrees/editor") return postWorktreeEditor(state, req);
      if (req.method === "GET" && pathname === "/api/state") return json(state.autoFetcher?.withOutcomes(state.scanner.snapshot) ?? state.scanner.snapshot);
      // Read-only and local (openspec/specs/environment-check): no network, nothing in a tracked repository.
      // `force` is what **Re-check** sends: the user just changed the machine, which no cache key can see.
      // `view=setup` is the wizard's System check: no per-agent checks, fixed setup verdicts.
      if (req.method === "GET" && pathname === "/api/environment") {
        const view = url.searchParams.get("view") ?? "settings";
        if (view !== "settings" && view !== "setup") return json({ error: "view must be setup or settings" }, 400);
        return json(await environmentReport(state.config, state.scanner.snapshot, { force: url.searchParams.get("force") === "1", view }));
      }
      if (req.method === "GET" && pathname === "/api/activity") return getActivity(state, url);
      if (req.method === "GET" && pathname === "/api/update") return json(updateStatus(state));
      if (req.method === "POST" && pathname === "/api/update/check") return postUpdateCheck(state);
      if (req.method === "GET" && pathname === "/api/setup") return json(await setupState(state.config, undefined, state.folderPicker));
      if (req.method === "POST" && pathname === "/api/setup/done") {
        const saved = await markSetupDone(state);
        // Automatic fetch waited for setup to end; arm it now rather than at the next scan.
        state.autoFetcher?.plan();
        return configJson(saved);
      }
      // A POST because it starts a process (the system's folder dialog); the body is never read.
      if (req.method === "POST" && pathname === "/api/setup/folder") return postSetupFolder(state);
      if (req.method === "POST" && pathname === "/api/setup/workspace-folder") return postWorkspaceFolder(state, req);
      if (req.method === "POST" && pathname === "/api/github/repos") return postGithubRepos(state, req);
      if (req.method === "POST" && pathname === "/api/github/clone") return postGithubClone(state, req);
      // Read-only and in memory: starts no process. `gitAvailable` is a PATH lookup, so Add from GitHub can say git is missing.
      if (req.method === "GET" && pathname === "/api/github/clones") return json({ clones: state.githubClones?.list() ?? [], gitAvailable: gitExecutable() !== undefined });
      if (req.method === "POST" && pathname === "/api/github/clones/cancel") return postGithubCloneCancel(state, req);
      if (req.method === "POST" && pathname === "/api/github/clones/dismiss") return postGithubCloneDismiss(state, req);
      if (req.method === "GET" && pathname === "/api/config") return configJson(state.config);
      const permissionMatch = /^\/api\/repos\/([^/]+)\/agent-permissions$/.exec(pathname);
      if (req.method === "GET" && permissionMatch) return getAgentPermissions(state, decodeURIComponent(permissionMatch[1]), url);
      if (req.method === "PUT" && pathname === "/api/config") return putConfig(state, req);
      if (req.method === "POST" && pathname === "/api/discover") return postDiscover(state, req);
      if (req.method === "POST" && pathname === "/api/repos/track") return tracking(() => postTrackRepo(state, req));
      if (req.method === "POST" && pathname === "/api/ignore-paths") return tracking(() => postIgnorePath(state, req));
      const enabledMatch = /^\/api\/repos\/([^/]+)\/enabled$/.exec(pathname);
      if (req.method === "POST" && enabledMatch) return tracking(() => postRepoEnabled(state, req, decodeURIComponent(enabledMatch[1])));
      const changeAgentMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/agent$/.exec(pathname);
      if (req.method === "POST" && changeAgentMatch) return tracking(() => postChangeAgent(state, req, decodeURIComponent(changeAgentMatch[1]), decodeURIComponent(changeAgentMatch[2])));
      const deliveryMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/delivery$/.exec(pathname);
      if (deliveryMatch && (req.method === "GET" || req.method === "POST")) return lifecycleDeliveryRoute(state, req, decodeURIComponent(deliveryMatch[1]), decodeURIComponent(deliveryMatch[2]));
      const changePermissionMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/permission-profile$/.exec(pathname);
      if (req.method === "POST" && changePermissionMatch) return tracking(() => postChangePermissionProfile(state, req, decodeURIComponent(changePermissionMatch[1]), decodeURIComponent(changePermissionMatch[2])));
      if (req.method === "POST" && pathname === "/api/labels/color") return tracking(() => postLabelColor(state, req));
      if (req.method === "POST" && pathname === "/api/agent-sessions/fast-forward-warning") return tracking(() => postFastForwardWarning(state, req));
      const repoSetting = /^\/api\/repos\/([^/]+)\/(name|agent|labels|pr-title-convention|auto-fetch|forget)$/.exec(pathname);
      if (req.method === "POST" && repoSetting) {
        const id = decodeURIComponent(repoSetting[1]);
        if (repoSetting[2] === "name") return tracking(() => postRepoName(state, req, id));
        if (repoSetting[2] === "agent") return tracking(() => postRepoAgent(state, req, id));
        if (repoSetting[2] === "labels") return tracking(() => postRepoLabels(state, req, id));
        if (repoSetting[2] === "pr-title-convention") return tracking(() => postRepoPrTitleConvention(state, req, id));
        if (repoSetting[2] === "auto-fetch") return tracking(() => postRepoAutoFetch(state, req, id));
        return tracking(() => postRepoForget(state, id));
      }
      if (req.method === "GET" && pathname === "/api/shared-config") return getSharedConfig();
      if (req.method === "PUT" && pathname === "/api/shared-config") return putSharedConfig(state, req);
      if (req.method === "POST" && pathname === "/api/shared-config/preview") return postSharedConfigPreview(state, req);
      if (req.method === "POST" && pathname === "/api/shared-config/apply") return postSharedConfigApply(state, req);
      if (req.method === "GET" && pathname === "/api/pull-requests") return getPullRequests(state);
      if (req.method === "POST" && pathname === "/api/pull-requests/refresh") return postPullRequestsRefresh(state, req);
      if (req.method === "POST" && pathname === "/api/pull") return postPullAll(state);
      const pullOne = /^\/api\/repos\/([^/]+)\/pull$/.exec(pathname);
      if (req.method === "POST" && pullOne) return postPull(state, req, decodeURIComponent(pullOne[1]));
      const cleanupMatch = /^\/api\/repos\/([^/]+)\/cleanup$/.exec(pathname);
      if (cleanupMatch && req.method === "GET") return getCleanup(state, decodeURIComponent(cleanupMatch[1]));
      if (cleanupMatch && req.method === "POST") return postCleanup(state, req, decodeURIComponent(cleanupMatch[1]));
      const branchDeleteMatch = /^\/api\/repos\/([^/]+)\/branches\/delete$/.exec(pathname);
      if (branchDeleteMatch && req.method === "GET") return getBranchDelete(state, url, decodeURIComponent(branchDeleteMatch[1]));
      if (branchDeleteMatch && req.method === "POST") return postBranchDelete(state, req, decodeURIComponent(branchDeleteMatch[1]));
      const staleMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/stale-cleanup$/.exec(pathname);
      if (staleMatch && req.method === "GET") return getStaleCleanup(state, url, decodeURIComponent(staleMatch[1]), decodeURIComponent(staleMatch[2]));
      if (staleMatch && req.method === "POST") return postStaleCleanup(state, req, decodeURIComponent(staleMatch[1]), decodeURIComponent(staleMatch[2]));
      const dismissedMatch = /^\/api\/repos\/([^/]+)\/dismissed-changes$/.exec(pathname);
      if (dismissedMatch && req.method === "GET") return getDismissedChanges(state, decodeURIComponent(dismissedMatch[1]));
      const restoreMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/restore$/.exec(pathname);
      if (restoreMatch && req.method === "POST") return postRestore(state, req, decodeURIComponent(restoreMatch[1]), decodeURIComponent(restoreMatch[2]));
      const deleteFilesMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/delete-files$/.exec(pathname);
      if (deleteFilesMatch && req.method === "GET") return getDeleteFiles(state, decodeURIComponent(deleteFilesMatch[1]), decodeURIComponent(deleteFilesMatch[2]));
      if (deleteFilesMatch && req.method === "POST") return postDeleteFiles(state, req, decodeURIComponent(deleteFilesMatch[1]), decodeURIComponent(deleteFilesMatch[2]));
      const dismissMatch = /^\/api\/repos\/([^/]+)\/changes\/([^/]+)\/dismiss$/.exec(pathname);
      if (dismissMatch && req.method === "GET") return getDismiss(state, decodeURIComponent(dismissMatch[1]), decodeURIComponent(dismissMatch[2]));
      if (dismissMatch && req.method === "POST") return postDismiss(state, req, decodeURIComponent(dismissMatch[1]), decodeURIComponent(dismissMatch[2]));
      const projectConsoleMatch = /^\/api\/repos\/([^/]+)\/console$/.exec(pathname);
      if (req.method === "POST" && projectConsoleMatch) return projectConsoleRoute(state, decodeURIComponent(projectConsoleMatch[1]));
      const issuesMatch = /^\/api\/repos\/([^/]+)\/issues$/.exec(pathname);
      if (req.method === "POST" && issuesMatch) return postIssues(state, decodeURIComponent(issuesMatch[1]));
      const createChangeMatch = /^\/api\/repos\/([^/]+)\/changes$/.exec(pathname);
      if (req.method === "POST" && createChangeMatch) return postCreateChange(state, req, decodeURIComponent(createChangeMatch[1]));
      if (req.method === "POST" && pathname === "/api/scan") {
        const result: ScanTriggerResult = { started: state.scanner.trigger().started };
        return json(result);
      }
      return json({ error: "not found" }, 404);
    }

    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    return new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
}
