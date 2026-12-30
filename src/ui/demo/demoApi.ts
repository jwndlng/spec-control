import { mergedImplementation } from "../../shared/pullRequestLink.ts";
import { normalizeCustomCommands } from "../../shared/customCommands.ts";
// In-memory stand-in for the dashboard server. Nothing is read from or written to anywhere: a reload starts over.
import { isTimeZone, pageEvents, retained } from "../../shared/activity.ts";
import { labelKey, labelProblem, MAX_LABEL_COLORS } from "../../shared/labels.ts";
import { availableName } from "../../shared/nameHints.ts";
import { summarizeWorkInProgress } from "../../shared/workInProgress.ts";
import { AUTO_FETCH_SECONDS, DEFAULT_AUTO_FETCH_SECONDS } from "../../shared/types.ts";
import type { ChangeSnapshot, Config, DeleteFilesPreview, DeleteFilesResult, DismissFile, DismissPreview, DismissResult, DismissedChange, FolderPickResult, GithubClone, GithubCloneProgress, GithubRepoEntry, IntegratableRepo, PullBlockingFile, PullResult, RepoConfig, RepoSharedConfig, RepoSnapshot, SharedConfigApplyResult, SharedConfigPreview, SharedProfile, Snapshot, UpdateStatus } from "../../shared/types.ts";
import { parseGithubRepo } from "../../shared/github.ts";
import { isProjectName } from "../../shared/types.ts";
import { parseTaskLine } from "../../shared/taskLine.ts";
import { ApiError, type Api, type LifecycleDeliveryView, ConfigConflictError, labelLists, rememberRevision } from "../api.ts";
import { demoApply, demoBranchDeletePreview, demoDeleteBranch, demoPreview, newCleanupState, remainingWorktrees } from "./demoCleanup.ts";
import { createDemoSessions } from "./demoSessions.ts";
import { sampleArtifactFiles } from "./sampleArtifacts.ts";
import { buildActivity, buildIssues, buildPullRequests, buildSample, DEMO_CARRIED, demoEnvironment, DEMO_PROFILES, DEMO_ROOT } from "./sampleData.ts";
import type { Clock } from "./transcripts.ts";


/** The demo checks for nothing: a version that is no release, so the page explains that this build does not check. */
export const DEMO_UPDATE_STATUS: UpdateStatus = { enabled: false, current: "demo", outcome: "never", available: false };

// ---------------------------------------------------------------------------------------------------------------------
// One sample repository's first pull is blocked by the dashboard's own leftovers, so the visitor can try Resolve and
// pull: `.openspec.yaml` is the same on both sides, `prompt.md` is not, and everything here is made up.
// ---------------------------------------------------------------------------------------------------------------------
/** The demo visitor's home directory, as `GET /api/setup` reports it. */
const DEMO_HOME = "/home/demo";

const BLOCKED_REPO = "2f86b0cd"; // quill-docs
const BLOCKED_CHANGE = "add-import-redirects";
const BLOCKED_UPSTREAM = "4f19b7ce0a2d5168b3c47ae90d1f6825bb3c07ea";
const BLOCKED_FILES: PullBlockingFile[] = [
  {
    path: `openspec/changes/${BLOCKED_CHANGE}/.openspec.yaml`,
    kind: "leftover",
    differs: false,
    incoming: "9a3c1d5e7b02f48619cd3a7e04b8156f2c9d0e71",
    staged: "9a3c1d5e7b02f48619cd3a7e04b8156f2c9d0e71",
    worktree: "9a3c1d5e7b02f48619cd3a7e04b8156f2c9d0e71",
  },
  {
    path: `openspec/changes/${BLOCKED_CHANGE}/prompt.md`,
    kind: "leftover",
    differs: true,
    incoming: "1b74e0c6d9a25f38401e7bc3a5d68f291047c3ba",
    staged: "e52d8106f3ba9c74d015e6b82a39fc07461d9825",
    worktree: "e52d8106f3ba9c74d015e6b82a39fc07461d9825",
  },
];
const BLOCKED_HINT =
  "These files are left over from changes created here that the incoming commits already contain. Resolve and pull replaces them with the incoming version and keeps a copy of anything that differs.";
const BLOCKED_COPY = `/home/demo/.spec-control/pull-backups/${BLOCKED_REPO}/2026-02-14T09-41-08-317Z/openspec/changes/${BLOCKED_CHANGE}/prompt.md`;

// ---------------------------------------------------------------------------------------------------------------------
// Add from GitHub, simulated: a fictional owner's repositories, one already tracked (by its folder name), one with
// OpenSpec that brings a board along, one without, and one whose clone fails so Retry and Dismiss can be tried.
// ---------------------------------------------------------------------------------------------------------------------
const DEMO_GITHUB_OWNER = "acme";
interface DemoGithubRepo {
  name: string;
  description: string;
  private?: boolean;
  archived?: boolean;
  daysAgo: number;
  /** Uses OpenSpec: tracked once cloned, with the sample changes of the integrated sample repository. */
  openspec?: boolean;
  /** The clone fails with this reason. */
  fails?: string;
}
const DEMO_GITHUB_REPOS: DemoGithubRepo[] = [
  { name: "ledger-sync", description: "Nightly ledger reconciliation between the billing and accounting services", daysAgo: 1, openspec: true },
  { name: "brand-assets", description: "Logos, fonts and slide templates", daysAgo: 9 },
  { name: "legacy-billing", description: "The old invoicing service, kept for reference", private: true, daysAgo: 30, fails: "repository 'https://github.com/acme/legacy-billing.git/' not found — a private repository needs git credentials for github.com, for example through `gh auth setup-git`" },
  { name: "design-notes", description: "Decision records from before OpenSpec", archived: true, daysAgo: 400 },
];

/** A stable id for a path the demo made up, shaped like the server's. */
function demoId(path: string): string {
  let hash = 2166136261;
  for (const ch of path) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

export interface DemoApiOptions {
  now?: () => number;
  /** Simulated round trip, long enough for loading states to show. */
  latencyMs?: number;
  /** Drives the scripted terminals; tests pass one they advance by hand. */
  clock?: Clock;
}

/** A config's revision in the demo: a hash of its JSON, like the server's, so equal configs share one. */
function demoRevision(config: Config): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(config)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  return `"${(hash >>> 0).toString(16)}"`;
}

export function createDemoApi({ now = Date.now, latencyMs = 150, clock }: DemoApiOptions = {}): Api {
  const taskOverrides = new Map<string, string>();
  const taskKey = (repoId: string, change: string) => `${repoId}/${change}`;
  const sample = buildSample(now());
  let config: Config = sample.config;
  let generatedAt = sample.snapshot.generatedAt;
  // The demo's pull requests are synthetic and in memory: "refreshing" only moves this forward, nothing is fetched.
  let pullRequestsFetchedAt = now() - 2 * 60_000;

  // The current config's copy carries its revision, as the server's `ETag` does, so a stale save is refused here too.
  const reply = <T>(value: T): Promise<T> =>
    new Promise((resolve) =>
      setTimeout(() => {
        const copy = structuredClone(value);
        if ((value as unknown) === config) rememberRevision(copy as Config, demoRevision(config));
        resolve(copy);
      }, latencyMs),
    );

  /** Like `reply`, for operations that can refuse: the refusal arrives as a rejected promise, as over HTTP. */
  const attempt = <T>(operation: () => T): Promise<T> => {
    try {
      return reply(operation());
    } catch (err) {
      return new Promise((_, reject) => setTimeout(() => reject(err), latencyMs));
    }
  };

  // A repository enabled from the discovered list has never been scanned: it shows up empty, like a fresh one would.
  const emptyRepo = (id: string, name: string, path: string): RepoSnapshot => ({
    id,
    name,
    path,
    ok: true,
    scannedAt: generatedAt,
    isGit: true,
    currentBranch: "main",
    worktrees: [],
    changes: [],
  });

  // Shared config, simulated: the demo has no files, so it remembers which profile (and which version of it) each
  // sample repository "carries" and renders a stand-in config.yaml for the preview.
  // Seeded, so Projects shows carried profiles at first sight. A `stale` entry carries an older wording of its profile,
  // which is exactly what "outdated" means.
  let profiles: SharedProfile[] = structuredClone(DEMO_PROFILES);
  const carried = new Map<string, SharedProfile[]>(
    sample.snapshot.repos.flatMap((r) => {
      const entries = DEMO_CARRIED[r.name];
      if (!entries) return [];
      const applied = entries.flatMap(({ id, stale }) => {
        const profile = DEMO_PROFILES.find((p) => p.id === id);
        return profile ? [stale ? { ...profile, context: profile.context.split("\n")[0] } : structuredClone(profile)] : [];
      });
      return [[r.id, applied] as [string, SharedProfile[]]];
    }),
  );
  const same = (a: SharedProfile, b: SharedProfile) => a.context === b.context && JSON.stringify(a.rules) === JSON.stringify(b.rules);

  const sharedState = (repoId: string): RepoSharedConfig => ({
    unreadable: false,
    applied: (carried.get(repoId) ?? []).map((was) => {
      const now_ = profiles.find((p) => p.id === was.id);
      return { id: was.id, state: !now_ ? "orphaned" : same(was, now_) ? "in-sync" : "outdated" };
    }),
  });

  const MARK = "spec-control:shared";
  const renderConfig = (applied: SharedProfile[]): string => {
    const blocks = applied.filter((p) => p.context.trim()).map((p) => [`<!-- ${MARK}:begin ${p.id} — managed by spec-control, edits here are overwritten -->`, ...p.context.trim().split("\n"), `<!-- ${MARK}:end ${p.id} -->`, ""]);
    const context = [...blocks.flat(), "Sample project context (the project's own — never touched)."];
    const artifacts = [...new Set(applied.flatMap((p) => Object.keys(p.rules)))];
    const rules = artifacts.flatMap((artifact) => [`  ${artifact}:`, ...applied.flatMap((p) => (p.rules[artifact] ?? []).map((rule) => `    - ${rule} # ${MARK}:${p.id}`))]);
    return ["schema: spec-driven", "context: |", ...context.map((l) => (l ? `  ${l}` : "")), ...(rules.length ? ["rules:", ...rules] : []), ""].join("\n");
  };

  const desiredFor = (repoId: string, profileIds: string[]): { desired?: SharedProfile[]; refusal?: string } => {
    if (!config.repos.some((r) => r.enabled && r.id === repoId)) return { refusal: "not an enabled repository in the dashboard config" };
    const unknown = profileIds.filter((id) => !profiles.some((p) => p.id === id));
    if (unknown.length) return { refusal: `unknown profile${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}` };
    return { desired: profiles.filter((p) => profileIds.includes(p.id)) };
  };

  // Stands in for the server's sha256: the demo only needs a preview's digest to change when its texts do.
  const demoDigest = (before: string, after: string): string => {
    let hash = 0x811c9dc5;
    for (const ch of `${before}\0${after}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return hash.toString(16).padStart(8, "0");
  };
  const sharedPreview = (repoId: string, profileIds: string[]): SharedConfigPreview => {
    const before = renderConfig(carried.get(repoId) ?? []);
    const { desired, refusal } = desiredFor(repoId, profileIds);
    const after = desired ? renderConfig(desired) : before;
    return { repoId, current: sharedState(repoId), before, after, digest: demoDigest(before, after), refusal };
  };

  // In-memory equivalent of the server's dashboard-home dismissal records.
  const dismissed = new Map<string, DismissedChange>();
  const dismissKey = (repoId: string, name: string) => `${repoId}\0${name}`;
  const demoIdentity = (repoId: string, change: ChangeSnapshot) => change.created ? `created:${change.created}` : `fallback:demo:${repoId}:${change.name}`;
  const deletedFileKeys = new Set<string>();

  /** The board without session worktrees: what the sessions themselves are validated against. */
  /** Every repository the sample can describe: the tracked ones, plus any that has been integrated in this session. */
  const sampleRepo = (id: string): RepoSnapshot | undefined => sample.snapshot.repos.find((s) => s.id === id) ?? sample.integrated.find((s) => s.id === id) ?? clonedBoards.get(id);

  const baseSnapshot = (): Snapshot => ({
    generatedAt,
    repos: config.repos.filter((r) => r.enabled).map((r) => {
      const known = sampleRepo(r.id);
      return known ? known : emptyRepo(r.id, r.name, r.path);
    }),
  });

  const activityLog = buildActivity(sample.snapshot, now());
  /** Long enough to see "Pulling…", like a fetch over a network would be. */
  const PULL_MS = Math.min(900, latencyMs * 6);
  const pulled = new Set<string>();
  let leftoversResolved = false;
  const simulatedPull = (repoId: string): PullResult | undefined => {
    const repo = snapshot().repos.find((r) => r.id === repoId);
    if (!repo?.ok || !repo.isGit) return undefined;
    const base = { repoId, fetched: true, branch: repo.currentBranch, upstream: `origin/${repo.currentBranch}`, defaultBranch: repo.defaultBranch };
    if (repo.onDefaultBranch === false) return { ...base, update: "skipped", reason: `on ${repo.currentBranch}, not ${repo.defaultBranch}; only fetched` };
    // One sample repository is blocked by the dashboard's own leftovers until the visitor tries Resolve and pull.
    if (repoId === BLOCKED_REPO && !leftoversResolved) {
      return {
        ...base,
        update: "refused",
        reason: `Your local changes to the following files would be overwritten by merge: ${BLOCKED_FILES.map((f) => f.path).join(" ")}`,
        blocking: structuredClone(BLOCKED_FILES),
        resolvable: { upstream: BLOCKED_UPSTREAM, files: structuredClone(BLOCKED_FILES) },
        hint: BLOCKED_HINT,
      };
    }
    if (pulled.has(repoId)) return { ...base, update: "up-to-date" };
    pulled.add(repoId);
    // a made-up but stable number of new commits per sample repository
    return { ...base, update: "fast-forwarded", commits: 1 + (Number.parseInt(repoId.slice(0, 2), 16) % 5) };
  };

  /** Resolving in the demo removes nothing anywhere: it answers with what the dashboard would say for those files. */
  const simulatedResolve = (repoId: string, upstream: string): PullResult | undefined => {
    const repo = snapshot().repos.find((r) => r.id === repoId);
    if (!repo?.ok || !repo.isGit) return undefined;
    const base = { repoId, fetched: false, branch: repo.currentBranch, upstream: `origin/${repo.currentBranch}`, defaultBranch: repo.defaultBranch };
    if (repoId !== BLOCKED_REPO || leftoversResolved || upstream !== BLOCKED_UPSTREAM) {
      return { ...base, update: "refused", reason: "the blocking files are no longer the ones that were shown; pull again to see where they stand" };
    }
    leftoversResolved = true;
    pulled.add(repoId);
    return {
      ...base,
      update: "fast-forwarded",
      commits: 2,
      resolved: [{ path: BLOCKED_FILES[0].path }, { path: BLOCKED_FILES[1].path, copy: BLOCKED_COPY }],
    };
  };

  // What the visitor removed with Clean up: gone from the board until a reload.
  const cleanupState = newCleanupState();
  const cleanedUp = (repo: RepoSnapshot): RepoSnapshot => {
    const worktrees = remainingWorktrees(cleanupState, repo.worktrees);
    return worktrees.length === repo.worktrees.length ? repo : { ...repo, worktrees, workInProgress: summarizeWorkInProgress(worktrees) };
  };
  /** Cleanup sees the sample's own checkouts, not session worktrees: those are removed from the sessions view. */
  const cleanupTarget = (repoId: string): RepoSnapshot => {
    const repo = sampleRepo(repoId);
    if (!repo || !config.repos.some((r) => r.id === repoId && r.enabled)) throw new ApiError(404, "unknown repository");
    if (!repo.ok || !repo.isGit) throw new ApiError(409, "not a tracked, successfully scanned git repository");
    return repo;
  };

  const snapshot = (): Snapshot => ({
    generatedAt,
    repos: config.repos
      .filter((r) => r.enabled)
      .map((r) => {
        const known = sampleRepo(r.id);
        const withTasks = known ? { ...known, changes: known.changes.map((change) => {
          const text = taskOverrides.get(taskKey(r.id, change.name));
          if (text === undefined) return change;
          let done = 0;
          let awaiting = 0;
          let total = 0;
          const awaitingTasks: string[] = [];
          for (const line of text.split(/\r?\n/)) {
            const task = parseTaskLine(line);
            if (!task) continue;
            total++;
            if (/^[xX]$/.test(task.state)) done++;
            else if (task.state === "~") { awaiting++; awaitingTasks.push(task.text); }
          }
          return { ...change, tasks: { done, total, awaiting, ...(awaitingTasks.length ? { awaitingTasks } : {}) } };
        }) } : undefined;
        const repo = withTasks ? cleanedUp({ ...withTasks, name: r.name, changes: withTasks.changes.filter((change) => !deletedFileKeys.has(dismissKey(r.id, change.name)) || [change.checkout, ...(change.otherCheckouts ?? [])].some((c) => c && !c.isMain)) }) : emptyRepo(r.id, r.name, r.path);
        // A session's worktree is a worktree of its repository, so `git worktree list` — the snapshot — has it too.
        const sessionWorktrees = config.agentSessions.enabled ? demoSessions.gitWorktrees(r.id) : [];
        const worktrees = [...repo.worktrees, ...sessionWorktrees];
        // The roll-up is derived from the checkouts, so it has to follow them.
        const withSessions = sessionWorktrees.length > 0 ? { ...repo, worktrees, workInProgress: summarizeWorkInProgress(worktrees) } : repo;
        return profiles.length > 0 ? { ...withSessions, sharedConfig: sharedState(r.id) } : withSessions;
      }),
  });

  // Add from GitHub's in-memory state: the clones, what they brought, and the workspace folders "created".
  const githubClones: GithubClone[] = [];
  const clonedBoards = new Map<string, RepoSnapshot>();
  const clonedWithoutOpenSpec: IntegratableRepo[] = [];
  const createdFolders = new Set<string>();
  let cloneSeq = 1;
  /** Long enough to watch the progress bar on the overview. */
  const CLONE_MS = latencyMs * 30;
  /** Made-up progress, one report per step, spread over `CLONE_MS`. */
  const CLONE_STEPS: Omit<GithubCloneProgress, "updatedAt">[] = [
    { phase: "connecting" },
    ...[12, 31, 54, 78, 100].map((percent) => ({ phase: "receiving" as const, percent, receivedBytes: Math.round(percent * 48_000) })),
    { phase: "resolving", percent: 60 },
    { phase: "resolving", percent: 100 },
    { phase: "checkout", percent: 100 },
  ];
  /** The pending step of each running clone, so Cancel can stop it. */
  const cloneTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** A cloned repository's board: the integrated sample repository's changes, under the clone's own id and path. */
  const clonedBoard = (id: string, name: string, path: string): RepoSnapshot => {
    const base = sample.integrated[0];
    if (!base) return emptyRepo(id, name, path);
    return {
      ...structuredClone(base),
      id,
      name,
      path,
      scannedAt: new Date(now()).toISOString(),
      worktrees: base.worktrees.filter((w) => w.isMain).map((w) => ({ ...w, path })),
      changes: base.changes.filter((c) => !c.checkout || c.checkout.isMain).map((c) => ({ ...structuredClone(c), repoId: id, checkout: c.checkout ? { ...c.checkout, path } : undefined })),
    };
  };
  const takenPaths = () => new Set([...config.repos.map((r) => r.path), ...sample.candidates.map((c) => c.path), ...sample.integratable.map((r) => r.path), ...githubClones.map((c) => c.path)]);

  /** Still without OpenSpec: the sample's integratable repositories minus the ones the visitor has already set up. */
  const integratable = () => [...sample.integratable, ...clonedWithoutOpenSpec].filter((r) => !config.repos.some((c) => c.id === r.id));

  const demoSessions: ReturnType<typeof createDemoSessions> = createDemoSessions({
    now,
    clock,
    getConfig: () => config,
    getSnapshot: () => baseSnapshot(),
    integratable,
    // The recording ended, which here stands for `openspec/config.yaml` appearing: track it and show its board.
    onIntegrated: (path) => {
      const repo = [...sample.integratable, ...clonedWithoutOpenSpec].find((r) => r.path === path);
      if (!repo || config.repos.some((r) => r.id === repo.id)) return;
      config = { ...config, repos: [...config.repos, { id: repo.id, path: repo.path, name: repo.name, enabled: true }] };
      generatedAt = new Date(now()).toISOString();
    },
  });

  // Same answers as the server: 404 for a repository that is not enabled or a change it does not have.
  const findChange = (repoId: string, change: string): { change: ChangeSnapshot; dir: string } => {
    const repo = snapshot().repos.find((r) => r.id === repoId);
    if (!repo) throw new ApiError(404, "not an enabled repository in the dashboard config");
    if (!/^[A-Za-z0-9._-]+$/.test(change)) throw new ApiError(400, "invalid change name");
    const found = repo.changes.find((c) => c.name === change);
    if (!found) throw new ApiError(404, "unknown change");
    const dir = found.archived ? `${repo.path}/openspec/changes/archive/${found.archived}-${change}` : `${repo.path}/openspec/changes/${change}`;
    return { change: found, dir };
  };
  /** Reversible dismissal preview, including every checkout that holds the logical change. */
  const demoDismissPreview = (repoId: string, name: string): DismissPreview => {
    const { change } = findChange(repoId, name);
    if (change.archived) throw new ApiError(404, `"${name}" is archived; only active changes can be dismissed`);
    const checkouts = [change.checkout, ...(change.otherCheckouts ?? [])].filter((c) => c !== undefined);
    return { repoId, name, identity: demoIdentity(repoId, change), ...(change.created ? { created: change.created } : {}), copies: checkouts.map((c) => ({ path: c.path, ...(c.branch ? { branch: c.branch } : {}) })), message: "This hides the change from the board. Its files stay in every checkout, and any running agent continues." };
  };
  /** File deletion remains a separate, main-checkout-only simulation. */
  const demoDeleteFilesPreview = (repoId: string, name: string): DeleteFilesPreview => {
    const { change } = findChange(repoId, name);
    if (change.archived) throw new ApiError(404, `"${name}" is archived`);
    const checkouts = [change.checkout, ...(change.otherCheckouts ?? [])].filter((c) => c !== undefined);
    if (checkouts.length > 0 && !checkouts.some((c) => c.isMain)) throw new ApiError(404, `"${name}" exists only in a linked worktree`);
    const paths = [".openspec.yaml", ...Object.values(sampleArtifactFiles(change)).flatMap((byPath) => Object.keys(byPath))];
    const files: DismissFile[] = paths.sort().map((path) => ({ path, state: "restorable" }));
    if (change.stage === "drafts") files.push({ path: "notes.md", state: "lost" });
    const copies = checkouts.filter((c) => !c.isMain).map((c) => ({ path: c.path, branch: c.branch }));
    return { repoId, name, isGit: true, files, copies, fingerprint: `demo:${repoId}:${name}` };
  };
  const failing = <T>(work: () => T): Promise<T> => {
    try {
      return reply(work());
    } catch (err) {
      return Promise.reject(err);
    }
  };
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  /** One configured repository changed, as the dashboard's per-repository routes do; 404 when it is not configured. */
  const updateRepo = (repoId: string, change: (repo: RepoConfig) => RepoConfig): Config => {
    if (!config.repos.some((r) => r.id === repoId)) throw new ApiError(404, "repository not found");
    config = { ...config, repos: config.repos.map((r) => (r.id === repoId ? change(r) : r)) };
    return config;
  };

  return {
    state: () => reply(snapshot()),
    lifecycleDeliveries: (_repoId, changeName) => reply(demoLifecycleDeliveries(changeName, now())),
    retryLifecycleDelivery: () => failing(() => { throw new ApiError(503, "the demo does not persist lifecycle deliveries"); }),
    changeArtifacts: (repoId, changeName) =>
      failing(() => {
        const { change, dir } = findChange(repoId, changeName);
        const files = sampleArtifactFiles(change);
        return {
          change: { repoId, name: change.name, schema: change.schema, dir, archived: Boolean(change.archived) },
          artifacts: change.artifacts.map((a) => ({ ...a, files: Object.entries(files[a.id] ?? {}).map(([path, original]) => { const text = a.id === "tasks" && path === "tasks.md" ? taskOverrides.get(taskKey(repoId, changeName)) ?? original : original; return { path, bytes: bytes(text) }; }).sort((x, y) => (x.path < y.path ? -1 : 1)) })),
        };
      }),
    artifactFile: (repoId, changeName, path) =>
      failing(() => {
        const { change } = findChange(repoId, changeName);
        if (!path || path.startsWith("/") || path.split("/").includes("..")) throw new ApiError(400, "path must be relative to the change directory");
        const original = Object.values(sampleArtifactFiles(change)).find((byPath) => path in byPath)?.[path];
        const text = path === "tasks.md" ? taskOverrides.get(taskKey(repoId, changeName)) ?? original : original;
        if (text === undefined) throw new ApiError(404, "no such file in this change");
        return { path, bytes: bytes(text), text };
      }),
    confirmTask: (repoId, changeName, expectedText, lineNumber) => failing(() => {
      const { change } = findChange(repoId, changeName);
      if (change.archived) throw new ApiError(409, "archived changes cannot be confirmed");
      const original = sampleArtifactFiles(change).tasks["tasks.md"];
      const current = taskOverrides.get(taskKey(repoId, changeName)) ?? original;
      if (!original || current !== expectedText) throw new ApiError(409, "the task file changed; refresh and try again");
      const lines = current.split(/(?<=\n)/);
      const line = lines[lineNumber - 1];
      if (!line || !/^\s*(?:[-*+]|\d+[.)])\s+\[\s*~\s*\]/.test(line)) throw new ApiError(409, "this task is no longer awaiting confirmation; refresh and try again");
      lines[lineNumber - 1] = line.replace(/\[\s*~\s*\]/, "[x]");
      taskOverrides.set(taskKey(repoId, changeName), lines.join(""));
      generatedAt = new Date(now()).toISOString();
      return { confirmed: true as const };
    }),
    // Built once from the sample, like a log that was written while the sample came about; kept for the same 7 days,
    // filtered and paged like the real one.
    activity: (query) => {
      const at = now();
      // A zone this browser cannot name falls back to UTC, as the real client does on the server's 400.
      const zone = query?.tz && isTimeZone(query.tz) ? query : { ...query, tz: undefined };
      return reply(pageEvents(retained(activityLog, at), zone, at));
    },
    config: () => reply(config),
    // Fixed sample data, derived from the config the visitor is looking at: no process, no PATH, no file, no connection.
    environment: (_force, view) => reply(demoEnvironment(config, now(), view)),
    // Setup is done in the demo; the sample workspace is suggested again once the visitor removed it as a root.
    setup: () => reply({ pending: false, home: DEMO_HOME, platform: "linux" as const, suggestedRoots: config.scanRoots.includes(DEMO_ROOT) ? [] : [DEMO_ROOT], folderPicker: true }),
    // No dialog in a web page: Choose folder… adds the sample workspace, so the visitor sees the button work.
    pickFolder: () => reply<FolderPickResult>({ status: "chosen", path: DEMO_ROOT }),
    // Nothing is created anywhere: the folder exists for this page only, so the wizard can save it as a root.
    createWorkspaceFolder: (path) =>
      attempt(() => {
        const trimmed = path.trim();
        const expanded = (trimmed === "~" ? DEMO_HOME : trimmed.startsWith("~/") ? `${DEMO_HOME}/${trimmed.slice(2)}` : trimmed).replace(/\/+$/, "");
        if (!expanded.startsWith("/")) throw new ApiError(400, "the folder must be an absolute path (~ is accepted)");
        if (createdFolders.has(expanded) || expanded === DEMO_ROOT || expanded === DEMO_HOME) throw new ApiError(409, `${expanded} already exists`);
        createdFolders.add(expanded);
        return { path: expanded };
      }),
    // Made up: a fictional owner's repositories, whoever is asked for. No process, no network.
    listGithubRepos: (owner) =>
      reply({
        status: "ok" as const,
        owner: owner || DEMO_GITHUB_OWNER,
        truncated: false,
        repos: [
          // One the visitor already has: the first sample repository, as if its origin were on GitHub.
          ...sample.snapshot.repos.slice(0, 1).map((r): GithubRepoEntry => ({ repo: `${owner || DEMO_GITHUB_OWNER}/${r.name}`, description: "Already tracked here", private: false, archived: false, pushedAt: new Date(now() - 2 * 3600_000).toISOString(), added: true })),
          ...DEMO_GITHUB_REPOS.map((r): GithubRepoEntry => ({ repo: `${owner || DEMO_GITHUB_OWNER}/${r.name}`, description: r.description, private: r.private === true, archived: r.archived === true, pushedAt: new Date(now() - r.daysAgo * 86_400_000).toISOString(), added: false })),
        ],
      }),
    // A clone that takes a moment and then is tracked, waits to be integrated, or fails — in this page's memory only.
    cloneGithub: (repoInput, root, name) =>
      attempt(() => {
        const parsed = parseGithubRepo(repoInput);
        if (!parsed.ok) throw new ApiError(400, parsed.reason);
        if (!isProjectName(name)) throw new ApiError(400, "the folder name must start with a letter or digit and use only letters, digits, '.', '_' and '-'");
        if (!config.scanRoots.includes(root)) throw new ApiError(404, "that is not one of the configured workspace roots");
        const path = `${root.replace(/\/+$/, "")}/${name}`;
        const finishedHere = githubClones.findIndex((c) => c.path === path && (c.state === "failed" || c.state === "cancelled"));
        if (finishedHere >= 0) githubClones.splice(finishedHere, 1);
        if (takenPaths().has(path)) throw new ApiError(409, `${path} already exists`);
        const clone: GithubClone = { id: `clone-${cloneSeq++}`, repo: parsed.repo, root, name, path, state: "cloning", startedAt: new Date(now()).toISOString() };
        githubClones.push(clone);
        const known = DEMO_GITHUB_REPOS.find((r) => r.name === parsed.name);
        const finish = () => {
          cloneTimers.delete(clone.id);
          clone.progress = undefined;
          clone.finishedAt = new Date(now()).toISOString();
          if (known?.fails) {
            clone.state = "failed";
            clone.reason = known.fails;
            return;
          }
          const id = demoId(path);
          if (known?.openspec) {
            clonedBoards.set(id, clonedBoard(id, name, path));
            const repo: RepoConfig = { id, path, name, enabled: true };
            config = { ...config, repos: [...config.repos, { ...repo, name: availableName(repo, config.repos.map((r) => r.name)) }].sort((x, y) => x.path.localeCompare(y.path)) };
            generatedAt = new Date(now()).toISOString();
            clone.state = "tracked";
          } else {
            clonedWithoutOpenSpec.push({ id, path, name });
            clone.state = "integratable";
          }
        };
        // A failing one gives up while still connecting, as git does when GitHub refuses.
        const steps = known?.fails ? CLONE_STEPS.slice(0, 1) : CLONE_STEPS;
        const advance = (step: number) => {
          if (step >= steps.length) return finish();
          clone.progress = { ...steps[step], updatedAt: new Date(now()).toISOString() };
          cloneTimers.set(clone.id, setTimeout(() => advance(step + 1), CLONE_MS / steps.length));
        };
        advance(0);
        // As the server answers: the entry as it was when the clone started.
        return structuredClone(clone);
      }),
    cancelGithubClone: (id) =>
      attempt(() => {
        const clone = githubClones.find((c) => c.id === id);
        if (!clone) throw new ApiError(404, "no such clone");
        if (clone.state !== "cloning" && clone.state !== "queued") throw new ApiError(409, "the clone has already finished");
        clearTimeout(cloneTimers.get(clone.id));
        cloneTimers.delete(clone.id);
        Object.assign(clone, { state: "cancelled", progress: undefined, finishedAt: new Date(now()).toISOString() });
        return structuredClone(clone);
      }),
    githubClones: () => reply({ clones: githubClones, gitAvailable: true }),
    dismissGithubClone: (id) =>
      attempt(() => {
        const at = githubClones.findIndex((c) => c.id === id);
        if (at < 0) throw new ApiError(404, "no such clone");
        if (githubClones[at].state === "cloning" || githubClones[at].state === "queued") throw new ApiError(409, "the clone is still running");
        githubClones.splice(at, 1);
        return { clones: githubClones };
      }),
    markSetupDone: () => {
      const { setup: _, ...rest } = config;
      config = rest;
      return reply(config);
    },
    // The demo never checks for new versions: nothing to announce, and Check now is refused as when turned off.
    updateStatus: () => reply(DEMO_UPDATE_STATUS),
    checkForUpdate: () =>
      attempt((): UpdateStatus => {
        throw new ApiError(409, "the demo does not check for new versions");
      }),
    saveConfig: (next, revision) =>
      attempt(() => {
        if (revision !== undefined && revision !== demoRevision(config)) {
          throw new ConfigConflictError("the configuration was changed elsewhere since it was read", rememberRevision(structuredClone(config), demoRevision(config)));
        }
        config = structuredClone(next);
        return config;
      }),
    // The overview's instant actions, on the page's own copy of the config: gone after a reload, like every edit here.
    trackRepo: (path) =>
      failing(() => {
        const configured = config.repos.find((r) => r.path === path);
        if (configured) {
          config = { ...config, repos: config.repos.map((r) => (r === configured ? { ...r, enabled: true } : r)) };
          return config;
        }
        const ignored = config.ignorePaths.some((p) => path === p || path.startsWith(`${p}/`));
        const candidate = sample.candidates.find((c) => c.path === path);
        if (!candidate || ignored) throw new ApiError(404, "this folder is not a repository discovery offers for tracking");
        const name = availableName(
          candidate,
          config.repos.map((r) => r.name),
        );
        config = {
          ...config,
          repos: [...config.repos, { id: candidate.id, path: candidate.path, name, enabled: true }].sort((x, y) => x.path.localeCompare(y.path)),
        };
        return config;
      }),
    setRepoEnabled: (repoId, enabled) =>
      failing(() => {
        if (!config.repos.some((r) => r.id === repoId)) throw new ApiError(404, "repository not found");
        config = { ...config, repos: config.repos.map((r) => (r.id === repoId ? { ...r, enabled } : r)) };
        return config;
      }),
    ignorePath: (path) => {
      const trimmed = path.replace(/\/+$/, "");
      return failing(() => {
        if (!trimmed.startsWith("/")) throw new ApiError(400, "path must be an absolute path");
        if (!config.ignorePaths.includes(trimmed)) config = { ...config, ignorePaths: [...config.ignorePaths, trimmed] };
        return config;
      });
    },
    renameRepo: (repoId, name) =>
      failing(() => {
        if (!name.trim()) throw new ApiError(400, "name must not be empty");
        return updateRepo(repoId, (r) => ({ ...r, name: name.trim() }));
      }),
    setRepoAgent: (repoId, { enabled, agentId, permissionProfile, allowedCommands }) =>
      failing(() => {
        if (enabled === undefined && agentId === undefined && permissionProfile === undefined && allowedCommands === undefined) throw new ApiError(400, "send enabled, agentId, permissionProfile or allowedCommands");
        if (typeof agentId === "string" && !config.agentSessions.agents.some((a) => a.id === agentId)) throw new ApiError(400, `unknown agent ${agentId}`);
        const normalized = allowedCommands === undefined ? undefined : normalizeCustomCommands(allowedCommands);
        if (normalized?.error) throw new ApiError(400, normalized.error);
        return updateRepo(repoId, (r) => {
          const agent: NonNullable<RepoConfig["agent"]> = { enabled: true, ...r.agent };
          if (enabled !== undefined) agent.enabled = enabled;
          if (agentId === null) delete agent.agentId;
          else if (agentId !== undefined) agent.agentId = agentId;
          if (permissionProfile === null) delete agent.permissionProfile;
          else if (permissionProfile !== undefined) agent.permissionProfile = permissionProfile;
          if (allowedCommands === null || normalized?.commands?.length === 0) delete agent.allowedCommands;
          else if (normalized?.commands) agent.allowedCommands = normalized.commands;
          return { ...r, agent };
        });
      }),
    setChangeAgent: (repoId, change, agentId) =>
      failing(() => {
        if (!config.agentSessions.enabled) throw new ApiError(403, "agent sessions are disabled");
        if (!config.agentSessions.agents.some((agent) => agent.id === agentId) && agentId !== null) throw new ApiError(400, `unknown agent ${agentId}`);
        const repo = config.repos.find((item) => item.id === repoId);
        const card = repo && snapshot().repos.find((item) => item.id === repoId)?.changes.find((item) => item.name === change && !item.archived);
        if (!repo) throw new ApiError(404, "repository not found");
        if (!card) throw new ApiError(404, "active change not found");
        const changeAgents = { ...repo.agent?.changeAgents };
        if (agentId === null) delete changeAgents[change]; else changeAgents[change] = agentId;
        const agent = { enabled: true, ...repo.agent };
        if (Object.keys(changeAgents).length) agent.changeAgents = changeAgents; else delete agent.changeAgents;
        config = { ...config, repos: config.repos.map((item) => item.id === repoId ? { ...item, agent } : item) };
        return config;
      }),
    setChangePermissionProfile: (repoId, change, permissionProfile) =>
      failing(() => {
        if (!config.agentSessions.enabled) throw new ApiError(403, "agent sessions are disabled");
        const repo = config.repos.find((item) => item.id === repoId);
        const card = repo && snapshot().repos.find((item) => item.id === repoId)?.changes.find((item) => item.name === change && !item.archived);
        if (!repo) throw new ApiError(404, "repository not found");
        if (!card) throw new ApiError(404, "active change not found");
        const overrides = { ...(repo.agentOverrides ?? {}) };
        if (permissionProfile === null) {
          const existing = overrides[change];
          if (existing) {
            const { permissionProfile: _profile, ...rest } = existing;
            if (Object.keys(rest).length) overrides[change] = rest; else delete overrides[change];
          }
        } else overrides[change] = { ...overrides[change], permissionProfile };
        config = { ...config, repos: config.repos.map((item) => item.id === repoId ? { ...item, ...(Object.keys(overrides).length ? { agentOverrides: overrides } : { agentOverrides: undefined }) } : item) };
        return config;
      }),
    setRepoLabels: (repoId, patch) =>
      failing(() => {
        const lists = labelLists(patch);
        if (Object.keys(lists).length === 0) throw new ApiError(400, "send labels or hiddenLabels");
        for (const list of Object.values(lists)) {
          list.forEach((label, i) => {
            const problem = labelProblem(label, list.slice(0, i));
            if (problem) throw new ApiError(400, problem);
          });
        }
        return updateRepo(repoId, (r) => {
          const next: RepoConfig = { ...r };
          for (const [key, list] of Object.entries(lists) as ["labels" | "hiddenLabels", string[]][]) {
            if (list.length) next[key] = list.map((l) => l.trim());
            else delete next[key];
          }
          return next;
        });
      }),
    setRepoPrTitleConvention: (repoId, convention) =>
      failing(() => {
        if (convention !== null && convention !== "conventional-commits") throw new ApiError(400, "convention must be conventional-commits or null");
        return updateRepo(repoId, ({ prTitleConvention: _old, ...r }) => (convention ? { ...r, prTitleConvention: convention } : r));
      }),
    // Stored like the real setting; the demo never fetches anything.
    setRepoAutoFetch: (repoId, seconds) =>
      failing(() => {
        if (seconds !== 0 && !AUTO_FETCH_SECONDS.includes(seconds)) throw new ApiError(400, `seconds must be one of ${AUTO_FETCH_SECONDS.join(", ")} or 0 for off`);
        return updateRepo(repoId, ({ autoFetchSeconds: _old, ...r }) => (seconds === DEFAULT_AUTO_FETCH_SECONDS ? r : { ...r, autoFetchSeconds: seconds }));
      }),
    setLabelColor: (label, hue) =>
      failing(() => {
        const problem = labelProblem(label);
        if (problem) throw new ApiError(400, problem);
        if (hue !== null && !(Number.isInteger(hue) && hue >= 0 && hue <= 359)) throw new ApiError(400, "hue must be null or a whole number from 0 to 359");
        const key = labelKey(label.trim());
        const colors = { ...config.labelColors };
        if (hue === null) delete colors[key];
        else colors[key] = hue;
        if (Object.keys(colors).length > MAX_LABEL_COLORS) throw new ApiError(400, `at most ${MAX_LABEL_COLORS} label colours`);
        const { labelColors: _, ...rest } = config;
        config = Object.keys(colors).length ? { ...rest, labelColors: colors } : rest;
        return config;
      }),
    setFastForwardWarning: (show) =>
      failing(() => {
        if (typeof show !== "boolean") throw new ApiError(400, "show must be true or false");
        config = { ...config, agentSessions: { ...config.agentSessions, confirmFastForward: show } };
        return config;
      }),
    forgetRepo: (repoId) =>
      failing(() => {
        const repo = config.repos.find((r) => r.id === repoId);
        if (!repo) throw new ApiError(404, "repository not found");
        if (repo.enabled) throw new ApiError(409, "disable the repository before forgetting it");
        config = { ...config, repos: config.repos.filter((r) => r.id !== repoId) };
        return config;
      }),
    discover: (scanRoots, ignorePaths) => {
      const roots = scanRoots ?? config.scanRoots;
      const ignored = (path: string) => (ignorePaths ?? config.ignorePaths).some((p) => path === p || path.startsWith(`${p.replace(/\/+$/, "")}/`));
      const inDemo = (root: string) => root === DEMO_ROOT || root.startsWith(`${DEMO_ROOT}/`) || DEMO_ROOT.startsWith(`${root.replace(/\/+$/, "")}/`);
      const tracked = new Set(config.repos.map((r) => r.id));
      return reply({
        candidates: roots.some(inDemo) ? sample.candidates.filter((c) => !tracked.has(c.id) && !ignored(c.path)) : [],
        integratable: integratable().filter((r) => !ignored(r.path) && roots.some((root) => r.path.startsWith(`${root.replace(/\/+$/, "")}/`))),
        errors: roots.filter((root) => !inDemo(root) && !createdFolders.has(root.replace(/\/+$/, ""))).map((root) => ({ root, message: "The demo cannot read your disk; only the sample workspace exists here." })),
      });
    },
    // A pull in the demo contacts nothing: it answers with what the dashboard would say for such a repository.
    pullRepo: (repoId) => {
      const result = simulatedPull(repoId);
      if (!result) return new Promise((_, reject) => setTimeout(() => reject(new Error("not a tracked, successfully scanned git repository")), latencyMs));
      generatedAt = new Date(now()).toISOString();
      return new Promise((resolve) => setTimeout(() => resolve(structuredClone(result)), PULL_MS));
    },
    pullRequests: () => reply(buildPullRequests(sample.snapshot, now(), pullRequestsFetchedAt)),
    // Made up, so a board never asks for them again; Refresh and the Pull requests view still simulate a fetch.
    syntheticPullRequests: true,
    // A refresh takes long enough for the control's running state to be visible, and answers with the same data.
    refreshPullRequests: () =>
      new Promise((resolve) =>
        setTimeout(() => {
          pullRequestsFetchedAt = now();
          resolve(structuredClone(buildPullRequests(sample.snapshot, now(), pullRequestsFetchedAt)));
        }, 600),
      ),
    pullAll: () => {
      const results = snapshot().repos.flatMap((r) => simulatedPull(r.id) ?? []);
      generatedAt = new Date(now()).toISOString();
      return new Promise((resolve) => setTimeout(() => resolve(structuredClone({ results })), PULL_MS));
    },
    // Confirming Resolve and pull in the demo writes nothing: the outcome is the one the dashboard would report.
    resolvePull: (repoId, claim) => {
      const result = simulatedResolve(repoId, claim.upstream);
      if (!result) return new Promise((_, reject) => setTimeout(() => reject(new Error("not a tracked, successfully scanned git repository")), latencyMs));
      generatedAt = new Date(now()).toISOString();
      return new Promise((resolve) => setTimeout(() => resolve(structuredClone(result)), PULL_MS));
    },
    cleanupPreview: (repoId) => attempt(() => demoPreview(cleanupState, cleanupTarget(repoId))),
    cleanup: (repoId, selection) =>
      attempt(() => {
        const result = demoApply(cleanupState, cleanupTarget(repoId), selection);
        generatedAt = new Date(now()).toISOString();
        return result;
      }),
    // Deleting a branch in the demo deletes nothing anywhere: the worktree leaves the in-memory board until a reload.
    branchDeletePreview: (repoId, path) => attempt(() => demoBranchDeletePreview(cleanupState, cleanupTarget(repoId), path)),
    deleteBranch: (repoId, request) =>
      attempt(() => {
        const result = demoDeleteBranch(cleanupState, cleanupTarget(repoId), request);
        generatedAt = new Date(now()).toISOString();
        return result;
      }),
    // The demo's changes leave nothing over once archived: nothing is stale, so nothing is offered or removed.
    staleCleanupPreview: (repoId, name) => attempt(() => ({ repoId, name, backupRoot: "~/.spec-control/branch-backups" })),
    staleCleanup: (repoId, name) => attempt(() => ({ repoId, name, items: [], refused: "the demo has no leftovers to clean up" })),
    staleCleanupInBackground: () =>
      attempt(() => {
        throw new ApiError(409, "the demo has no leftovers to clean up");
      }),
    // Dismiss persists only a reversible in-memory record until the demo is reloaded.
    dismissPreview: (repoId, name) => attempt(() => demoDismissPreview(repoId, name)),
    dismissChange: (repoId, name, identity) =>
      attempt(() => {
        const preview = demoDismissPreview(repoId, name);
        if (identity !== preview.identity) throw new ApiError(409, `"${name}" changed identity; refresh and try again`);
        dismissed.set(dismissKey(repoId, name), { repoId, name, identity, ...(preview.created ? { created: preview.created } : {}), dismissedAt: new Date(now()).toISOString() });
        return { name, identity, dismissed: true as const };
      }),
    dismissedChanges: (repoId) => attempt(() => ({ changes: [...dismissed.values()].filter((d) => d.repoId === repoId && snapshot().repos.find((r) => r.id === repoId)?.changes.some((c) => c.name === d.name && !c.archived)) })),
    restoreChange: (repoId, name, identity) => attempt(() => {
      const record = dismissed.get(dismissKey(repoId, name));
      if (record?.identity === identity) dismissed.delete(dismissKey(repoId, name));
      return { name, identity, dismissed: false as const };
    }),
    deleteFilesPreview: (repoId, name) => attempt(() => demoDeleteFilesPreview(repoId, name)),
    deleteChangeFiles: (repoId, name, fingerprint) => attempt(() => {
      const preview = demoDeleteFilesPreview(repoId, name);
      if (fingerprint !== preview.fingerprint) throw new ApiError(409, `"${name}" changed since it was shown`);
      deletedFileKeys.add(dismissKey(repoId, name));
      return { name, staged: true };
    }),
    scan: () => {
      generatedAt = new Date(now()).toISOString();
      return reply({ started: true });
    },
    // Listing issues in the demo starts nothing: the sample issues are made up.
    listIssues: (repoId) =>
      attempt(() => {
        if (!snapshot().repos.some((r) => r.id === repoId)) throw new ApiError(404, "unknown or disabled repository");
        return buildIssues(sample.snapshot, repoId, now());
      }),
    // The demo does not write to disk: creating a change would need a place for it to persist, which the demo has not.
    createChange: () => new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "the demo does not persist changes")), latencyMs)),
    sharedConfig: () => reply({ profiles }),
    saveSharedConfig: (next) => {
      profiles = structuredClone(next.profiles);
      return reply({ profiles });
    },
    previewSharedConfig: (assignments) =>
      reply({
        previews: assignments.map(({ repoId, profileIds }) => sharedPreview(repoId, profileIds)),
      }),
    applySharedConfig: (assignments) => {
      const results = assignments.map(({ repoId, profileIds, digest }): SharedConfigApplyResult => {
        const { desired, refusal } = desiredFor(repoId, profileIds);
        if (!desired) return { repoId, result: "refused", reason: refusal };
        if (digest !== sharedPreview(repoId, profileIds).digest) return { repoId, result: "refused", reason: "the file or the profiles changed since the preview; preview again" };
        const unchanged = renderConfig(desired) === renderConfig(carried.get(repoId) ?? []);
        carried.set(repoId, structuredClone(desired));
        return { repoId, result: unchanged ? "unchanged" : "written" };
      });
      generatedAt = new Date(now()).toISOString();
      return reply({ results });
    },

    // Agent sessions are simulated: state lives in memory, terminals play hand-written recordings, nothing is started.
    sessions: () => reply(demoSessions.list()),
    // Its pull requests are synthetic, with no branch behind them to check out.
    openSession: (repoId, change, action, options) =>
      options?.resolveConflicts
        ? new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "the demo does not start sessions on a pull request's branch")), latencyMs))
        : options?.removeDuplicate
          ? new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "the demo does not start a session to remove a duplicate")), latencyMs))
          : attempt(() => demoSessions.open(repoId, change, action, options)),
    retryHandoff: () => failing(() => { throw new ApiError(404, "unknown phase handoff"); }),
    openConsole: () => attempt(() => demoSessions.openConsole()),
    openProjectConsole: (repoId) => attempt(() => demoSessions.openProjectConsole(repoId)),
    startIntegration: (path) => attempt(() => demoSessions.openIntegration(path)),
    createProject: () => new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "the demo does not create folders")), latencyMs)),
    resumeSession: (id) => attempt(() => demoSessions.resume(id)),
    shipSession: (id, request) => attempt(() => demoSessions.ship(id, request)),
    confirmPhaseComplete: () => failing(() => { throw new ApiError(503, "the demo does not persist lifecycle checkpoints"); }),
    acceptUnresolvedArchive: () => failing(() => { throw new ApiError(503, "the demo does not publish lifecycle checkpoints"); }),
    finishChecks: (repoId, change) => failing(() => {
      const current = snapshot().repos.find((r) => r.id === repoId)?.changes.find((c) => c.name === change && !c.archived);
      if (!current || !mergedImplementation(current, buildPullRequests(sample.snapshot, now(), pullRequestsFetchedAt).repos)) throw new ApiError(409, "No linked merged implementation with unresolved tasks is known.");
      const action = current.stage === "done" ? "validate" : "implement";
      const existing = demoSessions.list().sessions.find((s) => s.repoId === repoId && s.change === change);
      if (existing) {
        if (existing.state !== "running") demoSessions.resume(existing.id);
        return demoSessions.prompt(existing.id, action);
      }
      const session = demoSessions.open(repoId, change, action);
      return { ...session, submitted: true };
    }),
    resolveConflicts: (id) => attempt(() => demoSessions.resolveConflicts(id)),
    // Its pull requests are synthetic: nothing could merge, so no Merge prompt is ever sent or recorded.
    mergeSession: () => new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "the demo does not merge pull requests")), latencyMs)),
    // There is no machine behind the demo: the control is shown and enabled, and pressing it starts nothing.
    openEditor: () => new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "The demo opens no editor")), latencyMs)),
    openWorktreeEditor: () => new Promise((_, reject) => setTimeout(() => reject(new ApiError(503, "The demo opens no editor")), latencyMs)),
    removeWorktree: (repoId, name) => attempt(() => demoSessions.removeWorktree(repoId, name)),
    closeSession: (id, removeWorktree) => attempt(() => demoSessions.close(id, removeWorktree)),
    closeSessionInBackground: (id) => attempt(() => demoSessions.closeInBackground(id)),
    deleteSession: (id) => attempt(() => demoSessions.delete(id)),
    worktreeStatus: (id) => attempt(() => demoSessions.status(id)),
    promptSession: (id, action) => attempt(() => demoSessions.prompt(id, action)),
    openTerminal: (id, handlers) => demoSessions.terminal(id, handlers),
  };
}

function demoLifecycleDeliveries(changeName: string, now: number): LifecycleDeliveryView[] {
  const updatedAt = new Date(now).toISOString();
  if (changeName === "idempotency-keys") return [{
    id: "demo-proposal-pending", phase: "proposal", revision: 1, state: "pending", pullRequestNumber: 42,
    pullRequestUrl: "https://github.com/acme/api-platform/pull/42", recovery: [], attempts: 1, updatedAt,
  }];
  if (changeName === "deprecate-v1-auth") return [{
    id: "demo-implementation-blocked", phase: "implementation", revision: 2, state: "blocked",
    blocker: "GitHub has not confirmed the implementation checkpoint.", recovery: ["retry"], attempts: 2, updatedAt,
  }];
  if (changeName === "add-health-endpoint") return [{
    id: "demo-archive-pending", phase: "archive", revision: 1, state: "pending", pullRequestNumber: 57,
    pullRequestUrl: "https://github.com/acme/api-platform/pull/57", recovery: [], attempts: 1, updatedAt,
  }];
  return [];
}
