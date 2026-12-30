// One change with its artifacts, as an overlay over the board it belongs to. The header comes from the snapshot the
// boards use; file lists and file text are fetched on demand. Explicit writes are limited to confirming an awaiting
// task and dismissing the change, each after its own user action and server-side recheck.
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ChangeArtifactEntry, ChangeArtifacts, ChangeSession, ChangeSnapshot, DeleteFilesPreview, DeleteFilesResult, DismissPreview, DismissResult, RepoSnapshot, Snapshot, TaskProgress } from "../shared/types.ts";
import { parseTaskLine } from "../shared/taskLine.ts";
import { ApiError, api, type LifecycleDeliveryView } from "./api.ts";
import { CopyButton, CopyRefButton, Meter } from "./kanban.tsx";
import { type LinkResolver, renderMarkdown } from "./markdown.tsx";
import { backTarget, CONSOLE_TAB, PROMPT_TAB, changePath, type DetailQuery, parseDetailQuery, repoPath, serializeDetailQuery } from "./routes.ts";
import { ConsolePanel, ConsoleSessionList, ResolveConflicts, ShipOperationStatus } from "./sessionPanel.tsx";
import { archivePrerequisiteNotice, consoleAvailable, consoleSession, consoleSessions, consoleTabAvailable, handoffStatusLabel, lifecycleSession } from "./sessionState.ts";
import { useSessionUi } from "./sessions.tsx";
import { isComplete } from "../shared/columns.ts";
import { promptBody } from "./boardMarks.ts";
import { BranchBadge } from "./checkout.tsx";
import { IconCheck, IconCopy } from "./icons.tsx";
import { SourceIssueLink } from "./importIssues.tsx";
import { usePullRequests } from "./pullRequests.tsx";
import { StaleCleanupDialog } from "./staleCleanup.tsx";
import { DeleteFilesDialog, DismissDialog } from "./dismissChange.tsx";
import { duplicateNotice, staleHint, staleReason } from "./staleState.ts";
import { deletedFilesNotice, dismissedNotice, dismissOffer } from "./dismissState.ts";
import { checkoutHint, daysSince, leftoverHint, pendingArchiveHint, relTime, splitPathLabel } from "./format.ts";
import { currentQuery, followInApp, href, hrefWithQuery, navigate, onRouteChange, replaceQuery } from "./url.ts";
import { dismissActiveSelect } from "./select.tsx";
import { phaseReadyForVerification, LifecycleTimeline, lifecycleTimelineModel, shouldShowDirectShipAction, visibleLifecycleDeliveries, type LifecyclePhase } from "./lifecycleTimeline.tsx";
import { SessionControls, ShipButton } from "./sessions.tsx";
import { isArchiveBranch, isImplementationPullRequest, linkedPullRequest, phasePullRequest } from "../shared/pullRequestLink.ts";

export function artifactLabel(id: string): string {
  return id.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

export function PromptContent({ prompt }: { prompt: string }) {
  return <div class="detail-prompt-content" role="note" aria-label="Prompt"><p>{prompt}</p></div>;
}

export interface Selection {
  artifactId?: string;
  file?: string;
}

/**
 * What is on screen for a URL: the console when the URL names it and the change has one, else the named artifact and
 * file when they exist, else the first artifact that has content and its first file. A stale link — a missing
 * artifact, a missing file, or the console for a change without a session — therefore never produces an error.
 */
export function resolveSelection(artifacts: ChangeArtifactEntry[], query: Pick<DetailQuery, "artifact" | "file">, hasConsole = false, hasPrompt = false): Selection {
  if (query.artifact === CONSOLE_TAB && hasConsole) return { artifactId: CONSOLE_TAB };
  if (query.artifact === PROMPT_TAB && hasPrompt) return { artifactId: PROMPT_TAB };
  const withContent = artifacts.filter((a) => a.files.length > 0);
  const artifact = withContent.find((a) => a.id === query.artifact) ?? withContent[0];
  if (!artifact) return {};
  const file = artifact.files.find((f) => f.path === query.file) ?? artifact.files[0];
  return { artifactId: artifact.id, file: file.path };
}

/**
 * The change's own file a relative link in `shownFile` names (design D4 of desktop-window-fixes): the target joined
 * with the shown file's directory, `.` and `..` resolved, `#…` and `?…` dropped. Undefined when it leaves the change's
 * directory, is only a fragment or names a file the view does not list.
 */
export function artifactLinkTarget(target: string, shownFile: string, artifacts: ChangeArtifactEntry[]): Required<Selection> | undefined {
  const path = target.replace(/[?#].*$/s, "");
  if (!path || path.startsWith("/") || path.includes("\\")) return undefined;
  const segments = shownFile.split("/").slice(0, -1);
  for (const raw of path.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
    } else segments.push(segment);
  }
  const file = segments.join("/");
  const artifact = artifacts.find((a) => a.files.some((f) => f.path === file));
  return artifact ? { artifactId: artifact.id, file } : undefined;
}

/** Links between the change's files: the detail URL with that file selected, keeping the board the view came from. */
export function artifactLinks(repoId: string, changeName: string, shownFile: string, artifacts: ChangeArtifactEntry[], from: string | undefined): LinkResolver {
  return {
    resolve(target) {
      const selection = artifactLinkTarget(target, shownFile, artifacts);
      if (!selection) return undefined;
      return hrefWithQuery(changePath(repoId, changeName), serializeDetailQuery({ artifact: selection.artifactId, file: selection.file, raw: false, from }));
    },
  };
}

/** Same line shape and the same three states the scanner counts, so the checklist's label cannot disagree with the boxes below it. */
export function taskProgress(markdown: string): TaskProgress {
  const states = markdown.split(/\r?\n/).flatMap((line) => {
    const task = parseTaskLine(line);
    return task ? [task.state] : [];
  });
  return {
    done: states.filter((state) => state.toLowerCase() === "x").length,
    awaiting: states.filter((state) => state === "~").length,
    total: states.length,
  };
}

/**
 * The text of every `- [~]` task in file order, as the scanner reads it but unbounded: the view has the whole file.
 * Plain text, rendered as text — what the user has to check or do, shown before the checklist.
 */
export function awaitingTaskTexts(markdown: string): string[] {
  return awaitingTaskRows(markdown).map((task) => task.text);
}

export function awaitingTaskRows(markdown: string): { text: string; lineNumber: number }[] {
  const rows: { text: string; lineNumber: number }[] = [];
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const task = parseTaskLine(line);
    if (task?.state === "~") rows.push({ text: task.text, lineNumber: index + 1 });
  }
  return rows;
}

export function absoluteFilePath(changeDir: string, file: string): string {
  return `${changeDir.replace(/\/+$/, "")}/${file}`;
}

export type FileState =
  | { status: "ok"; path: string; text: string }
  | { status: "too-large"; path: string; message: string }
  | { status: "error"; path: string; message: string };

/** The previous state when nothing changed, so an unchanged poll re-renders nothing and the scroll position stays. */
export function nextFileState(prev: FileState | null, next: FileState): FileState {
  if (!prev || prev.status !== next.status || prev.path !== next.path) return next;
  if (prev.status === "ok" && next.status === "ok") return prev.text === next.text ? prev : next;
  return (prev as { message: string }).message === (next as { message: string }).message ? prev : next;
}

export function nextListing(prev: ChangeArtifacts | null, next: ChangeArtifacts): ChangeArtifacts {
  return prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

export function fileFailure(path: string, err: unknown): FileState {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof ApiError && err.status === 413) return { status: "too-large", path, message };
  return { status: "error", path, message };
}

function AppLink({ path, query = "", class: className, children }: { path: string; query?: string; class?: string; children: ComponentChildren }) {
  return (
    <a class={className} href={href(path, undefined, query)} onClick={(e) => followInApp(e, path, query)}>
      {children}
    </a>
  );
}

export function ChangeNotFound({ repo, repoId, changeName }: { repo?: RepoSnapshot; repoId: string; changeName: string }) {
  return (
    <div class="empty">
      <h1>Change not found</h1>
      {repo ? (
        <p>
          <strong>{repo.name}</strong> has no change named <code>{changeName}</code>. It may have been renamed or removed.
        </p>
      ) : (
        <p>
          No tracked repository with the id <code>{repoId}</code>, so the change <code>{changeName}</code> cannot be shown.
        </p>
      )}
      <AppLink class="btn primary" path="/">
        Back to Projects
      </AppLink>
    </div>
  );
}

/**
 * Closing the overlay is a navigation to the board it belongs to — never the browser's Back, which leaves the app when
 * the view was opened from a pasted URL or in a new tab. One function for the close control, the backdrop and Escape.
 */
export function detailClose(from: string | undefined, repoId: string, go: (path: string, query: string) => void = navigate): () => void {
  return () => {
    const back = backTarget(from, repoId);
    go(back.path, back.query);
  };
}

/** The console's terminal box (`ConsolePanel` renders it), where Escape belongs to the agent rather than the overlay. */
export const TERMINAL_SELECTOR = ".session-terminal";

/**
 * A `keydown` listener that closes on Escape — except while the keyboard is in a terminal, where Escape belongs to the
 * agent. The close control and the backdrop stay, so there is always a way out that a terminal cannot swallow.
 */
export function closeOnEscape(onClose: () => void): (e: KeyboardEvent) => void {
  return (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    // Duck-typed rather than `instanceof Element`, so this stays a pure function testable without a DOM.
    const target = e.target as { closest?: (selector: string) => unknown } | null;
    if (typeof target?.closest === "function" && target.closest(TERMINAL_SELECTOR)) return;
    if (dismissActiveSelect()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    onClose();
  };
}

// Backdrops a press started on. A click is dispatched to the common ancestor of press and release, so a text selection
// dragged out of the panel would otherwise land on the backdrop and close the overlay.
const pressedBackdrops = new WeakSet<EventTarget>();

/**
 * The modal shell: a dimmed backdrop over the board and a bounded panel on it. The board behind is made inert by
 * `App`, so the panel needs no focus trap of its own.
 */
export function DetailOverlay({ label, onClose, panelRef, children }: { label: string; onClose: () => void; panelRef?: RefObject<HTMLDivElement>; children: ComponentChildren }) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the backdrop is a pointer shortcut; Escape and the close control are its keyboard equivalents
    <div
      class="overlay detail-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) pressedBackdrops.add(e.currentTarget);
        else pressedBackdrops.delete(e.currentTarget);
      }}
      onClick={(e) => {
        if (e.target !== e.currentTarget || !pressedBackdrops.has(e.currentTarget)) return;
        pressedBackdrops.delete(e.currentTarget);
        onClose();
      }}
    >
      <div class="detail" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={panelRef}>
        {children}
      </div>
    </div>
  );
}

export function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" class="btn sm ghost detail-close" onClick={onClose} title="Close (Esc)" aria-label="Close">
      ✕
    </button>
  );
}

// The change is a full snapshot entry in the ordinary case, and just a name for a worktree whose change is gone.
export function DetailHeader({
  repo,
  change,
  from,
  onClose,
  onDismiss,
  onDeleteFiles,
}: {
  repo: RepoSnapshot;
  change: ChangeSnapshot | Pick<ChangeSnapshot, "name" | "warnings">;
  from?: string;
  onClose: () => void;
  /** Opens the dismiss confirmation; absent where dismissing is not offered at all. */
  onDismiss?: () => void;
  onDeleteFiles?: () => void;
}) {
  // The repository's board, with its filters when that is the board the view was opened from.
  const back = backTarget(from, repo.id);
  const repoLink = back.path === repoPath(repo.id) ? back : { path: repoPath(repo.id), query: "" };
  return (
    <div class="repo-head detail-head">
      <div class="row">
        <h1 class="crumbs">
          <AppLink class="crumb-link" path={repoLink.path} query={repoLink.query}>
            {repo.name}
          </AppLink>
          <span class="sep">/</span>
          <span class="mono change-name">{change.name}</span>
          {"column" in change && <CopyRefButton project={repo.name} change={change.name} />}
        </h1>
        {onDismiss && "column" in change && <DismissButton change={change} failing={!repo.ok} onDismiss={onDismiss} />}
        {onDeleteFiles && "column" in change && !change.archived && <button type="button" class="btn sm ghost delete-change-files" disabled={!repo.ok} title="Delete only the main checkout's change files" onClick={onDeleteFiles}>Delete change files</button>}
        <CloseButton onClose={onClose} />
      </div>
      {"column" in change && <ChangeFacts change={change} />}
      {"column" in change && <ChangeDependencies change={change} repo={repo} from={from} />}
      {change.warnings?.map((w) => (
        <div key={w} class="notice warn">
          {w}
        </div>
      ))}
    </div>
  );
}

/** Quiet until hovered or focused, so it never reads as the change's next step. */
function DismissButton({ change, failing, onDismiss }: { change: ChangeSnapshot; failing: boolean; onDismiss: () => void }) {
  const offer = dismissOffer(change);
  if (!offer.shown || failing) return null;
  return (
    <button
      type="button"
      class="btn sm ghost dismiss-change"
      title="Hide this change from the board while preserving its files and any running agent"
      onClick={onDismiss}
    >
      Dismiss change
    </button>
  );
}

function ChangeFacts({ change, now = Date.now() }: { change: ChangeSnapshot; now?: number }) {
  const age = daysSince(change.lastActivityAt, now);
  const pending = pendingArchiveHint(change);
  const leftover = leftoverHint(change);
  return (
    <>
      <div class="row detail-facts">
        <span class="badge" title="The column this change is in">
          {change.column}
        </span>
        <span class="badge" title={change.lastActivityAt ? `last activity ${change.lastActivityAt}` : "no activity date"}>
          {change.archived ? `archived ${change.archived}` : `updated ${relTime(change.lastActivityAt, now)} ago`}
        </span>
        {isComplete(change.stage) && age !== undefined && <span class="badge success">✓ complete · {age}d</span>}
        {pending && (
          <span class="badge warning" title={pending.title}>
            ⑂ {pending.label}
          </span>
        )}
        {leftover && (
          <span class="badge warning" title={leftover.title}>
            ⚠ {leftover.label}
          </span>
        )}
        {change.branchMatch && <BranchBadge branch={change.branchMatch} hint={checkoutHint(change)} />}
        {change.checkout && !change.checkout.isMain && <WorktreePath path={change.checkout.path} />}
        {change.sourceIssue && <SourceIssueLink issue={change.sourceIssue} place="detail" />}
      </div>
    </>
  );
}

/**
 * The change's worktree path, copied on activation (change-detail: "The detail header shows and copies the change's
 * worktree path"). The path's parent is clipped, its last segment — the worktree's own name — always shows; it confirms
 * only once the clipboard took the text.
 */
export function WorktreePath({ path }: { path: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  const { head, tail } = splitPathLabel(path);
  const label = done ? "Copied" : `Copy worktree path ${path}`;
  return (
    <span class="worktree-path-wrap">
      <span class="badge worktree-path mono truncate" title={path}>
        <span class="text" aria-hidden="true">
        <span class="head">{head}</span>
        {tail && <span class="tail">{tail}</span>}
        </span>
      </span>
      <button type="button" class={`btn sm ghost copy-path-icon ${done ? "done" : ""}`} title={done ? "Copied" : `Copy worktree path ${path}`} aria-label={label} onClick={() => navigator.clipboard.writeText(path).then(() => setDone(true), () => {})}>
        {done ? <IconCheck size={13} /> : <IconCopy size={13} />}
      </button>
      <span class="visually-hidden" aria-live="polite">
        {done ? "Copied" : ""}
      </span>
    </span>
  );
}

const DEPENDENCY_STATE_TEXT = { met: "met", waiting: "waiting", missing: "missing", cycle: "cycle" } as const;

/**
 * Both directions of `depends-on.yaml`: what this change waits for, each with its state in words, and the changes that
 * wait for it. A name the snapshot has links to that change's detail view, keeping the board it was opened from; a
 * `missing` one is plain text. Nothing when the change has neither.
 */
export function ChangeDependencies({ change, repo, from }: { change: Pick<ChangeSnapshot, "dependsOn" | "requiredBy" | "blocked">; repo: RepoSnapshot; from?: string }) {
  if (!change.dependsOn?.length && !change.requiredBy?.length && !change.blocked) return null;
  const query = serializeDetailQuery({ raw: false, from });
  const known = (name: string) => repo.changes.some((c) => c.name === name);
  const nameOf = (name: string) =>
    known(name) ? (
      <AppLink class="mono" path={changePath(repo.id, name)} query={query}>
        {name}
      </AppLink>
    ) : (
      <span class="mono">{name}</span>
    );
  return (
    <div class="detail-deps">
      {(change.dependsOn?.length || change.blocked) && (
        <div class="detail-deps-group">
          <span class="detail-deps-label">
            Depends on · <span class={change.blocked ? "warn-text" : "ok-text"}>{change.blocked ? "blocked — Implement is held back" : "all met"}</span>
          </span>
          <ul>
            {(change.dependsOn ?? []).map((d) => (
              <li key={d.name} class={`dep-${d.state}`}>
                {nameOf(d.name)} <span class="dep-state">— {DEPENDENCY_STATE_TEXT[d.state]}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {change.requiredBy?.length ? (
        <div class="detail-deps-group">
          <span class="detail-deps-label">Required by</span>
          <ul>
            {change.requiredBy.map((name) => (
              <li key={name}>{nameOf(name)}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Prompt (when present), one tab per artifact of the change's schema, and — when the change has a session or a session
 * worktree — the Console tab after them. Prompt and Console are not artifacts and carry no state label.
 */
export function ArtifactTabs({ artifacts, selected, onSelect, console: hasConsole = false, prompt = false }: { artifacts: ChangeArtifactEntry[]; selected?: string; onSelect: (id: string) => void; console?: boolean; prompt?: boolean }) {
  return (
    <div class="detail-tabs" role="tablist" aria-label="Change content">
      {prompt && (
        <button type="button" role="tab" class={`detail-tab ${selected === PROMPT_TAB ? "on" : ""}`} aria-selected={selected === PROMPT_TAB} onClick={() => onSelect(PROMPT_TAB)}>
          Prompt
        </button>
      )}
      {artifacts.map((a) => {
        const empty = a.files.length === 0;
        return (
          <button
            key={a.id}
            type="button"
            role="tab"
            class={`detail-tab ${a.id === selected ? "on" : ""}`}
            aria-selected={a.id === selected}
            disabled={empty}
            title={empty ? `not written yet — ${a.status}` : undefined}
            onClick={() => onSelect(a.id)}
          >
            {artifactLabel(a.id)}
            <span class={`state ${a.status}`}>{a.status}</span>
          </button>
        );
      })}
      {hasConsole && (
        <button
          type="button"
          role="tab"
          class={`detail-tab console ${selected === CONSOLE_TAB ? "on" : ""}`}
          aria-selected={selected === CONSOLE_TAB}
          title="The agent's terminal for this change"
          onClick={() => onSelect(CONSOLE_TAB)}
        >
          Console
        </button>
      )}
    </div>
  );
}

export function FileList({ artifact, selected, onSelect }: { artifact: ChangeArtifactEntry; selected?: string; onSelect: (path: string) => void }) {
  if (artifact.files.length < 2) return null;
  return (
    <nav class="detail-files" aria-label={`Files of ${artifactLabel(artifact.id)}`}>
      {artifact.files.map((f) => (
        <button key={f.path} type="button" class={`detail-file mono ${f.path === selected ? "on" : ""}`} aria-current={f.path === selected ? "true" : undefined} onClick={() => onSelect(f.path)}>
          {f.path}
        </button>
      ))}
    </nav>
  );
}

/** The content column for one file state. `rendered` is the memoised Markdown of `state.text`. */
function AwaitingTaskList({ tasks, onConfirmTask }: { tasks: { text: string; lineNumber: number }[]; onConfirmTask?: (lineNumber: number) => Promise<void> }) {
  const [pendingLine, setPendingLine] = useState<number>();
  const [confirmedLine, setConfirmedLine] = useState<number>();
  const [confirmError, setConfirmError] = useState<string>();
  const inFlight = useRef(false);
  const confirm = async (lineNumber: number) => {
    if (!onConfirmTask || inFlight.current) return;
    inFlight.current = true;
    setPendingLine(lineNumber); setConfirmError(undefined);
    try { await onConfirmTask(lineNumber); setConfirmedLine(lineNumber); }
    catch (err) { setConfirmError(err instanceof Error ? err.message : String(err)); }
    finally { inFlight.current = false; setPendingLine(undefined); }
  };
  return <>
    <ul class="needs-you-list">{tasks.map(({ text, lineNumber }) => (
      <li>{text}{onConfirmTask && <button type="button" class="button small" disabled={pendingLine !== undefined || confirmedLine === lineNumber} onClick={() => void confirm(lineNumber)}>{pendingLine === lineNumber ? "Confirming…" : confirmedLine === lineNumber ? "Confirmed" : "Mark confirmed"}</button>}</li>
    ))}</ul>
    {confirmError && <p class="notice warn" role="alert">{confirmError} <button type="button" class="button small" onClick={() => void api.scan().catch(() => undefined)}>Refresh</button></p>}
  </>;
}

export function FileContent({ state, raw, isTasks, rendered, filePath, onConfirmTask }: { state: FileState; raw: boolean; isTasks: boolean; rendered: ComponentChildren; filePath?: string; onConfirmTask?: (lineNumber: number) => Promise<void> }) {
  if (state.status === "too-large") {
    return (
      <div class="notice warn detail-problem">
        <p>
          <code>{state.path}</code> is too large to display here ({state.message}).
        </p>
        {filePath && <CopyButton text={filePath} label="Copy file path" />}
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div class="notice danger detail-problem">
        Could not read <code>{state.path}</code>: {state.message}
      </div>
    );
  }
  const progress = isTasks ? taskProgress(state.text) : undefined;
  const needsYou = progress && (progress.awaiting ?? 0) > 0 ? awaitingTaskRows(state.text) : [];
  return (
    <>
      {progress && progress.total > 0 && (
        <div class="detail-meter wide">
          <Meter done={progress.done} total={progress.total} awaiting={progress.awaiting} />
          {needsYou.length > 0 && (
            <div class="awaiting-note" role="note">
              <p>
                <strong>
                  {needsYou.length} {needsYou.length === 1 ? "task needs" : "tasks need"} you
                </strong>{" "}
                — each is something to check or do that only you can. Confirm with <strong>Validate</strong>, when archiving, or here.
              </p>
              {onConfirmTask ? <AwaitingTaskList tasks={needsYou} onConfirmTask={onConfirmTask} /> : <ul class="needs-you-list">{needsYou.map(({ text }) => <li>{text}</li>)}</ul>}
            </div>
          )}
        </div>
      )}
      {raw ? <pre class="detail-raw">{state.text}</pre> : rendered}
    </>
  );
}

/**
 * Why a change is stale and the action that fits each reason (stale-changes: "The change detail offers the fitting action
 * for a stale change"). Clean up leftovers… opens the stale cleanup's dialog, which reads the leftovers afresh; carrying
 * an archive over and removing a duplicate start archive sessions whose prompts the server takes from its own scan.
 */
export function StaleNotice({ repo, change }: { repo: RepoSnapshot; change: ChangeSnapshot }) {
  const ui = useSessionUi();
  const [cleaning, setCleaning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const reason = staleReason(change, repo.defaultBranch);
  if (!reason) return null;
  const sessionsHere = consoleTabAvailable(ui.config, repo.id);
  const running = ui.sessions.some((s) => s.repoId === repo.id && s.change === change.name && s.state === "running");
  const startArchive = async (options: { carryOver?: boolean; removeDuplicate?: boolean }) => {
    setBusy(true);
    setFailure(await ui.start(repo.id, change.name, "archive", true, options));
    setBusy(false);
  };
  const duplicate = reason.duplicate ? duplicateNotice(change.name, reason.duplicate, { sessionsAvailable: sessionsHere, running }, repo.defaultBranch) : undefined;
  return (
    <div class="notice warn stale-notice" role="note">
      <p>
        <strong>{reason.title}.</strong> {staleHint(reason, sessionsHere, repo.defaultBranch)}
      </p>
      {duplicate && <p>{duplicate.text}</p>}
      {reason.kind === "leftovers" && (
        <button type="button" class="btn sm" ref={opener} onClick={() => setCleaning(true)}>
          Clean up leftovers…
        </button>
      )}
      {reason.kind === "stranded" && sessionsHere && !running && (
        <button type="button" class="btn sm primary" disabled={busy} onClick={() => startArchive({ carryOver: true })}>
          Carry over archive
        </button>
      )}
      {duplicate?.offered && (
        <button type="button" class="btn sm primary" disabled={busy} onClick={() => startArchive({ removeDuplicate: true })}>
          Remove duplicate
        </button>
      )}
      {failure && <p class="error">{failure}</p>}
      {cleaning && (
        <StaleCleanupDialog
          repoId={repo.id}
          change={change.name}
          onClose={() => setCleaning(false)}
          // The rescan drops the mark; the session poll drops removed worktrees from the listing within seconds.
          onDone={() => void api.scan().catch(() => undefined)}
          returnFocus={() => opener.current}
        />
      )}
    </div>
  );
}

export function ChangeDetail({
  snapshot,
  repoId,
  changeName,
  onDismissed,
}: {
  snapshot: Snapshot | null;
  repoId: string;
  changeName: string;
  /** Told the notice to show once the change was dismissed; the app shows it and picks up the rescan. */
  onDismissed?: (notice: string) => void;
}) {
  const ui = useSessionUi();
  // Cached only: the board this view opens over already refreshed a stale cache when it opened.
  const pullRequests = usePullRequests();
  const [dismissing, setDismissing] = useState(false);
  const [deletingFiles, setDeletingFiles] = useState(false);
  const [query, setQueryState] = useState<DetailQuery>(() => parseDetailQuery(currentQuery()));
  const [listing, setListing] = useState<ChangeArtifacts | null>(null);
  const [deliveries, setDeliveries] = useState<LifecycleDeliveryView[]>([]);
  const [deliveryError, setDeliveryError] = useState<string>();
  const [retryingDelivery, setRetryingDelivery] = useState<string>();
  const [retryingHandoff, setRetryingHandoff] = useState<string>();
  const [handoffError, setHandoffError] = useState<string>();
  const [confirmingPhase, setConfirmingPhase] = useState(false);
  const [confirmedActionId, setConfirmedActionId] = useState<string>();
  const [acceptingArchive, setAcceptingArchive] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [fileState, setFileState] = useState<FileState | null>(null);
  const panel = useRef<HTMLDivElement>(null);

  const setQuery = (patch: Partial<DetailQuery>) => {
    const next = { ...query, ...patch };
    setQueryState(next);
    replaceQuery(serializeDetailQuery(next));
  };

  // The tab is URL-backed, so browser back/forward navigation must restore it along with the other query state.
  useEffect(() => onRouteChange(() => setQueryState(parseDetailQuery(currentQuery()))), []);

  const repo = snapshot?.repos.find((r) => r.id === repoId);
  const change = repo?.changes.find((c) => c.name === changeName);
  const known = change !== undefined;

  // The console's own inputs. A worktree outlives its change, so a change the snapshot no longer carries can still
  // have one — that is what keeps an interrupted archive session reachable once its change is gone from the board.
  const sessions = useMemo(() => consoleSessions(ui.sessions, repoId, changeName), [ui.sessions, repoId, changeName]);
  const worktrees = useMemo(() => ui.worktrees.filter((w) => w.repoId === repoId && w.change === changeName), [ui.worktrees, repoId, changeName]);
  // Two questions, deliberately not one (see `sessionState.ts`): the tab exists for every change of a repository agent
  // sessions apply to, while `hasWork` — a session or a worktree — is what makes a change the snapshot has lost worth a
  // frame instead of "not found".
  const hasConsole = consoleTabAvailable(ui.config, repoId);
  const hasWork = consoleAvailable(ui.config, ui.sessions, ui.worktrees, repoId, changeName);
  const activeSession = sessions.find((session) => session.state === "running" && (!change?.created || Date.parse(session.createdAt) >= Date.parse(change.created)));
  const shownSession = consoleSession(sessions, query.session);
  const shownWorktree = worktrees.find((w) => w.path === shownSession?.worktreePath) ?? (shownSession ? undefined : worktrees[0]);

  // `snapshot` is a new object after every poll and every manual refresh, so both fetches follow the regular refresh.
  useEffect(() => {
    if (!known) return;
    let cancelled = false;
    api.changeArtifacts(repoId, changeName).then(
      (next) => {
        if (cancelled) return;
        setListing((prev) => nextListing(prev, next));
        setListError(null);
      },
      (err) => !cancelled && setListError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [repoId, changeName, known, snapshot]);

  useEffect(() => {
    if (!known) return;
    let cancelled = false;
    api.lifecycleDeliveries(repoId, changeName).then(
      (next) => { if (!cancelled) { setDeliveries(next); setDeliveryError(undefined); } },
      (err) => { if (!cancelled) setDeliveryError(err instanceof Error ? err.message : String(err)); },
    );
    return () => { cancelled = true; };
  }, [repoId, changeName, known, snapshot]);

  const retryDelivery = async (delivery: LifecycleDeliveryView) => {
    if (retryingDelivery) return;
    setRetryingDelivery(delivery.id);
    setDeliveryError(undefined);
    try {
      const next = await api.retryLifecycleDelivery(repoId, changeName, delivery.id);
      setDeliveries((current) => current.map((item) => item.id === next.id ? next : item));
    } catch (err) {
      setDeliveryError(err instanceof Error ? err.message : String(err));
      void api.lifecycleDeliveries(repoId, changeName).then(setDeliveries).catch(() => undefined);
    } finally { setRetryingDelivery(undefined); }
  };

  const confirmPhase = async () => {
    if (!activeSession?.managedActionId || confirmingPhase) return;
    setConfirmingPhase(true);
    setDeliveryError(undefined);
    try {
      await api.confirmPhaseComplete(activeSession.id, activeSession.managedActionId);
      setConfirmedActionId(activeSession.managedActionId);
      await ui.refresh();
    } catch (err) {
      setDeliveryError(err instanceof Error ? err.message : String(err));
    } finally { setConfirmingPhase(false); }
  };

  const acceptUnresolvedArchive = async () => {
    if (!activeSession?.managedActionId || acceptingArchive) return;
    setAcceptingArchive(true);
    setDeliveryError(undefined);
    try {
      await api.acceptUnresolvedArchive(activeSession.id, activeSession.managedActionId);
      await ui.refresh();
    } catch (err) {
      setDeliveryError(err instanceof Error ? err.message : String(err));
    } finally { setAcceptingArchive(false); }
  };

  const prompt = promptBody(change?.prompt);
  const selection = useMemo(() => resolveSelection(listing?.artifacts ?? [], query, hasConsole, Boolean(prompt)), [listing, query, hasConsole, prompt]);
  const onConsole = selection.artifactId === CONSOLE_TAB;
  const onPrompt = selection.artifactId === PROMPT_TAB;
  const file = selection.file;

  useEffect(() => {
    if (!known || !file) return;
    let cancelled = false;
    api.artifactFile(repoId, changeName, file).then(
      (content) => !cancelled && setFileState((prev) => nextFileState(prev, { status: "ok", path: file, text: content.text })),
      (err) => !cancelled && setFileState((prev) => nextFileState(prev, fileFailure(file, err))),
    );
    return () => {
      cancelled = true;
    };
  }, [repoId, changeName, known, file, snapshot]);

  const text = fileState?.status === "ok" ? fileState.text : undefined;
  const shownPath = fileState?.path;
  const rendered = useMemo(
    () => (text === undefined || shownPath === undefined ? null : renderMarkdown(text, artifactLinks(repoId, changeName, shownPath, listing?.artifacts ?? [], query.from))),
    [text, shownPath, listing, repoId, changeName, query.from],
  );
  // A link to another file of the change (`artifactLinks`) selects that file here; a modified click is left to the browser.
  const followFileLink = (event: MouseEvent) => {
    const anchor = (event.target as Element | null)?.closest?.("a.md-file-link");
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const linked = parseDetailQuery(new URL(anchor.href).search);
    setQuery({ artifact: linked.artifact, file: linked.file, raw: false });
  };

  // `from` never changes while the view is open: selecting a tab, a file or raw keeps it in the query.
  const close = useMemo(() => detailClose(query.from, repoId), [query.from, repoId]);
  useEffect(() => {
    const onKey = closeOnEscape(close);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);

  // Focus into the panel on open, back to wherever it was (the card's Show details) on close. The opener is read during
  // the first render: once this render commits, the page behind turns inert and the browser drops its focus. Giving it
  // back waits a tick, because the overlay unmounts before the page behind stops being inert.
  const [opener] = useState(() => document.activeElement);
  useEffect(() => {
    panel.current?.focus();
    return () => {
      setTimeout(() => {
        if (opener instanceof HTMLElement && opener.isConnected && !opener.closest("[inert]")) opener.focus();
      }, 0);
    };
  }, [opener]);

  const label = `Change ${changeName}`;

  // The change is gone from the snapshot but its worktree is not: show the frame with a working Console tab rather
  // than "not found", so the work left in that worktree stays reachable.
  if (snapshot && repo && !change && hasWork) {
    return (
      <DetailOverlay label={label} onClose={close} panelRef={panel}>
        <DetailHeader repo={repo} change={{ name: changeName }} from={query.from} onClose={close} />
        <ArtifactTabs artifacts={[]} selected={CONSOLE_TAB} onSelect={() => {}} console />
        <div class="detail-body">
          <ConsoleSessionList sessions={sessions} selected={shownSession?.id} onSelect={(id) => setQuery({ artifact: CONSOLE_TAB, session: id })} />
          <section class="detail-content">
            <p class="detail-hint">This change is no longer in the repository, so it has no artifacts to read. Its worktree is still here.</p>
            <ConsolePanel session={shownSession} worktree={shownWorktree} />
          </section>
        </div>
      </DetailOverlay>
    );
  }

  if (!snapshot || !repo || !change) {
    return (
      <DetailOverlay label={label} onClose={close} panelRef={panel}>
        <div class="repo-head detail-head">
          <div class="row">
            <span class="spacer" />
            <CloseButton onClose={close} />
          </div>
        </div>
        {!snapshot ? <div class="empty">Loading…</div> : <ChangeNotFound repo={repo} repoId={repoId} changeName={changeName} />}
      </DetailOverlay>
    );
  }

  const artifact = listing?.artifacts.find((a) => a.id === selection.artifactId);
  const dismissed = (result: DismissResult, preview: DismissPreview) => {
    setDismissing(false);
    onDismissed?.(dismissedNotice(result, preview));
    close();
  };
  const deletedFiles = (result: DeleteFilesResult) => {
    setDeletingFiles(false);
    onDismissed?.(deletedFilesNotice(result));
    close();
  };
  const filePath = listing && file ? absoluteFilePath(listing.change.dir, file) : undefined;
  const current = fileState && fileState.path === file ? fileState : null;
  const linkedPr = linkedPullRequest(change, pullRequests.data?.repos);
  const remote = pullRequests.data?.repos.find((entry) => entry.repoId === repoId);
  const implementationPr = phasePullRequest(change, "implementation", remote?.pullRequests)
    ?? (linkedPr && isImplementationPullRequest(change, linkedPr) ? linkedPr : undefined);
  const checkpointPr = implementationPr?.state === "open" ? implementationPr : linkedPr;
  const relevantSessions = sessions
    .filter((session) => session.repoId === repoId && session.change === changeName && ["draft", "implement", "fastForward", "validate", "archive"].includes(session.action))
    .filter((session) => !change.created || Date.parse(session.createdAt) >= Date.parse(change.created))
    .sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
  const archiveSession = lifecycleSession(relevantSessions.filter((session) =>
    session.inPlace || isArchiveBranch(change, session.branch)), "archive");
  const archiveWorktree = archiveSession && worktrees.find((worktree) => worktree.path === archiveSession.worktreePath);
  const implementationSession = relevantSessions.find((session) => session.action === "implement" || session.action === "fastForward")
    ?? (shownSession?.action === "custom" || shownSession?.action === "validate" ? shownSession : undefined);
  const implementationWorktree = implementationSession && worktrees.find((tree) => tree.path === implementationSession.worktreePath);
  const archivePrereq = archivePrerequisiteNotice(change, implementationPr, implementationWorktree, relevantSessions, deliveries);
  const lifecycleAction = (session: ChangeSession | undefined) =>
    session?.action === "archive" && !isArchiveBranch(change, session.branch) && !session.inPlace ? undefined : session?.action;
  const activeAction = activeSession && !activeSession.waitingReportedAt ? lifecycleAction(activeSession) : undefined;
  const workingPhase = activeAction === "draft" ? "Drafts" : activeAction === "implement" || activeAction === "fastForward" ? "Implementing" : activeAction === "archive" ? "Archived" : activeAction === "validate" ? "Done" : undefined;
  const latestLifecycleAction = lifecycleAction(relevantSessions[0]);
  const progressPhase = latestLifecycleAction === "draft" ? "Drafts" : latestLifecycleAction === "implement" || latestLifecycleAction === "fastForward" ? "Implementing" : latestLifecycleAction === "validate" ? "Done" : latestLifecycleAction === "archive" ? "Archived" : undefined;
  const changeHandoffs = ui.handoffs.filter((h) => h.repoId === repoId && h.change === changeName);
  const handoffPhaseOf = (action: ChangeSession["action"]): LifecyclePhase =>
    action === "draft" ? "Drafts" : action === "archive" ? "Archived" : action === "validate" ? "Done" : "Implementing";
  const handoffNotices: Partial<Record<LifecyclePhase, ComponentChildren>> = {};
  for (const handoff of changeHandoffs) {
    const phase = handoffPhaseOf(handoff.action);
    if (handoffNotices[phase]) continue;
    handoffNotices[phase] = handoff.state === "failed" ? (
      <>
        <small class="lifecycle-handoff-error" role="alert">{handoffStatusLabel(handoff)}</small>
        <div class="lifecycle-handoff-actions">
          <button
            type="button"
            class="btn sm"
            disabled={retryingHandoff !== undefined}
            onClick={async () => {
              setRetryingHandoff(handoff.id);
              setHandoffError(await ui.retryHandoff(handoff.id, true));
              setRetryingHandoff(undefined);
            }}
          >
            {retryingHandoff === handoff.id ? "Retrying…" : `Retry ${handoff.action === "archive" ? "Archive" : handoff.action === "implement" ? "Implement" : handoff.action}`}
          </button>
          {handoff.sourceSessionId && hasConsole && (
            <button
              type="button"
              class="btn sm ghost"
              onClick={() => setQuery({ artifact: CONSOLE_TAB, session: handoff.sourceSessionId, file: undefined })}
            >
              Previous transcript
            </button>
          )}
        </div>
      </>
    ) : (
      <small role="status">{handoffStatusLabel(handoff)}</small>
    );
  }
  for (const [phase, session] of [["Implementing", implementationSession], ["Archived", archiveSession]] as const) {
    if (handoffNotices[phase] || !session || session.conversationResume?.status !== "fresh") continue;
    const prevId = session.conversationResume.sourceSessionId;
    handoffNotices[phase] = (
      <>
        <small role="status">New conversation started — previous transcript available</small>
        {prevId && hasConsole && (
          <div class="lifecycle-handoff-actions">
            <button
              type="button"
              class="btn sm ghost"
              onClick={() => setQuery({ artifact: CONSOLE_TAB, session: prevId, file: undefined })}
            >
              Previous transcript
            </button>
          </div>
        )}
      </>
    );
  }
  const localOnly = repo?.isGit === false || remote?.reason === "not on GitHub";
  const timelineModel = lifecycleTimelineModel(change, change.artifacts, deliveries, change.archived ? undefined : checkpointPr, remote?.pullRequests ?? [], workingPhase, progressPhase, {
    unavailable: remote?.status === "failed" || remote?.status === "unavailable", localOnly, fetchedAt: remote?.fetchedAt,
  });
  const prOwner = checkpointPr && (["proposal", "implementation", "archive"] as const).find((phase) => timelineModel.pullRequests[phase].number === checkpointPr.number);
  if (checkpointPr?.state === "open" && prOwner && !change.archived) {
    timelineModel.actionPhase = { proposal: "Drafts", implementation: "Implementing", archive: "Archived" }[prOwner] as typeof timelineModel.actionPhase;
  }
  const visibleDeliveries = visibleLifecycleDeliveries(
    deliveries.filter((delivery) => timelineModel.persistence.some(({ id }) => id === delivery.id)), timelineModel.pullRequests,
  );
  const deliveryFor = (phase: LifecycleDeliveryView["phase"]) => visibleDeliveries.find((delivery) => delivery.phase === phase);
  const implementationDelivery = deliveryFor("implementation");
  const refreshFailed = remote?.status === "failed" || (remote?.status === "unavailable" && !localOnly);
  const completionAction = activeSession?.state === "running" && activeSession.managedActionId && (activeSession.action !== "archive" || archiveSession?.id === activeSession.id) && ["draft", "implement", "fastForward", "archive"].includes(activeSession.action)
    ? activeSession.action
    : undefined;
  const completionPhase = completionAction === "draft" ? "Drafts" : completionAction === "archive" ? "Archived" : completionAction ? "Implementing" : undefined;
  const completionConfirmed = Boolean(activeSession?.managedActionId && (activeSession.phaseCompletionConfirmedActionId === activeSession.managedActionId || confirmedActionId === activeSession.managedActionId));
  const completionDeliveryPhase: LifecycleDeliveryView["phase"] | undefined = completionAction === "draft" ? "proposal" : completionAction === "archive" ? "archive" : completionAction === "implement" || completionAction === "fastForward" ? "implementation" : undefined;
  const completionState = completionDeliveryPhase && timelineModel.pullRequests[completionDeliveryPhase].state;
  const completionNeedsReconfirm = Boolean(completionDeliveryPhase && deliveryFor(completionDeliveryPhase)?.recovery.includes("confirm-complete"));

  const readyToVerify = completionDeliveryPhase && phaseReadyForVerification(completionDeliveryPhase, change,
    Boolean(activeSession?.managedActionId && activeSession.unresolvedArchiveAcceptedActionId === activeSession.managedActionId));
  const confirmationMode = completionConfirmed || completionNeedsReconfirm ? "visible"
    : readyToVerify && !activeSession?.waitingReportedAt ? "optional" : "hidden";
  const confirmationControls = completionAction && <>
    <span class="lifecycle-completion-status" role="status">{completionNeedsReconfirm ? "Worktree changed; verify again before Ship" : completionConfirmed ? "Verifying worktree before Ship…" : "Confirm to verify and Ship this phase"}</span>
    {(!completionConfirmed || completionNeedsReconfirm) && <button type="button" class="btn sm" title="Verify this phase's artifacts and tasks, then open its pull request." disabled={confirmingPhase} onClick={() => void confirmPhase()}>{confirmingPhase ? "Verifying…" : completionNeedsReconfirm ? "Verify updated phase" : "Confirm & Ship"}</button>}
  </>;

  return (
    <>
    <DetailOverlay label={label} onClose={close} panelRef={panel}>
      <DetailHeader
        repo={repo}
        change={change}
        from={query.from}
        onClose={close}
        onDismiss={onDismissed ? () => setDismissing(true) : undefined}
        onDeleteFiles={onDismissed ? () => setDeletingFiles(true) : undefined}
      />
      <LifecycleTimeline
        key={changePath(repoId, changeName)}
        model={timelineModel}
        documentLink={(id) => listing?.artifacts.some((artifact) => artifact.id === id && artifact.files.length)
          ? hrefWithQuery(changePath(repoId, changeName), serializeDetailQuery({ ...query, artifact: id, file: undefined })) : undefined}
        question={activeSession?.waitingReportedAt && hasConsole ? {
          phase: activeSession.action === "archive" ? "Archived" : activeSession.action === "draft" ? "Drafts" : timelineModel.visualCurrent,
          open: () => setQuery({ artifact: CONSOLE_TAB, session: activeSession.id, file: undefined }),
        } : undefined}
        completionPhase={confirmationMode !== "hidden" && !localOnly && (completionState === "unshipped" || completionState === "upcoming" || completionNeedsReconfirm) ? completionPhase : undefined}
        draftChildren={timelineModel.draftActionPhase && activeSession?.state !== "running" && <SessionControls
          card={change}
          place="console"
          suppressSessionStatus
          pullRequest={checkpointPr}
          timelineAction="draft"
        />}
        completionChildren={confirmationMode === "optional" ? <details>
          <summary>Open {completionDeliveryPhase} PR manually</summary>
          {confirmationControls}
        </details> : confirmationControls}
        deliveryChildren={
        <>
          {implementationSession && timelineModel.pullRequest.state !== "merged" && !timelineModel.pullRequest.number && <ShipOperationStatus session={implementationSession} />}
          {shouldShowDirectShipAction("implementation", completionDeliveryPhase) && timelineModel.pullRequests.implementation.state === "unshipped" && implementationSession && implementationWorktree && <ShipButton session={implementationSession} worktree={implementationWorktree} />}
          {implementationDelivery?.recovery.includes("retry") && timelineModel.pullRequests.implementation.state !== "merged" && <button type="button" class="btn sm" disabled={retryingDelivery !== undefined} onClick={() => void retryDelivery(implementationDelivery)}>{retryingDelivery === implementationDelivery.id ? "Retrying…" : "Retry delivery"}</button>}
          {!refreshFailed && (!prOwner || prOwner === "implementation") && timelineModel.pullRequest.state !== "merged" && <ResolveConflicts change={change} compact />}
        </>
      }
        archivePrerequisite={archivePrereq.message ? <small class="lifecycle-prerequisite">{archivePrereq.message}</small> : undefined}
        handoffNotices={handoffNotices}
        deliveryActions={{
          proposal: deliveryFor("proposal")?.recovery.includes("retry") && <button type="button" class="btn sm" disabled={retryingDelivery !== undefined} onClick={() => { const item = deliveryFor("proposal"); if (item) void retryDelivery(item); }}>{retryingDelivery === deliveryFor("proposal")?.id ? "Retrying…" : "Retry delivery"}</button>,
          archive: <>
            {archiveSession && timelineModel.pullRequests.archive.state !== "merged" && !timelineModel.pullRequests.archive.number && <ShipOperationStatus session={archiveSession} />}
            {shouldShowDirectShipAction("archive", completionDeliveryPhase) && timelineModel.pullRequests.archive.state === "unshipped" && archiveSession && archiveWorktree && <ShipButton session={archiveSession} worktree={archiveWorktree} />}
            {deliveryFor("archive")?.recovery.includes("retry") && <button type="button" class="btn sm" disabled={retryingDelivery !== undefined} onClick={() => { const item = deliveryFor("archive"); if (item) void retryDelivery(item); }}>{retryingDelivery === deliveryFor("archive")?.id ? "Retrying…" : "Retry delivery"}</button>}
          </>,
        }}
      >
        {!activeSession?.waitingReportedAt && !(refreshFailed && checkpointPr?.state === "open") && <SessionControls
          card={change}
          place="console"
          suppressSessionStatus
          pullRequest={checkpointPr}
          into={activeSession}
          holdArchive={archivePrereq.blocked}
          consoleContext={{ selectedSessionId: shownSession?.id, isGit: repo.isGit !== false && !repo.noCommit }}
          timelineAction={timelineModel.draftActionPhase && !activeSession ? "main" : undefined}
        />}
      </LifecycleTimeline>
      {(deliveryError || handoffError || (activeSession?.action === "archive" && activeSession.managedActionId && change.archived && change.tasks && change.tasks.total > change.tasks.done)) && <section class="notice lifecycle-delivery" aria-label="Lifecycle delivery">
        {activeSession?.action === "archive" && activeSession.managedActionId && change.archived && change.tasks && change.tasks.total > change.tasks.done && <p>
          {activeSession.unresolvedArchiveAcceptedActionId === activeSession.managedActionId
            ? <><strong>Unresolved archive publication accepted.</strong> Task markers remain unchanged; delivery opens a PR for review and will not auto-merge.</>
            : <><strong>{change.tasks.total - change.tasks.done} archive tasks remain unresolved.</strong> Accepting publishes this archived checkpoint for review without marking tasks complete or enabling auto-merge. <button type="button" class="btn sm" disabled={acceptingArchive} onClick={() => void acceptUnresolvedArchive()}>{acceptingArchive ? "Accepting…" : "Accept and publish archive"}</button></>}
        </p>}
        {deliveryError && <p role="alert">Lifecycle action failed: {deliveryError}</p>}
        {handoffError && <p role="alert">Phase handoff failed: {handoffError}</p>}
      </section>}
      <StaleNotice repo={repo} change={change} />
      {(listing || hasConsole || prompt) && (
        <ArtifactTabs artifacts={listing?.artifacts ?? []} selected={selection.artifactId} onSelect={(id) => setQuery({ artifact: id, file: undefined })} console={hasConsole} prompt={Boolean(prompt)} />
      )}
      <div class="detail-body">
        {onConsole ? (
          <ConsoleSessionList sessions={sessions} selected={shownSession?.id} onSelect={(id) => setQuery({ artifact: CONSOLE_TAB, session: id })} />
        ) : (
          !onPrompt && artifact && <FileList artifact={artifact} selected={file} onSelect={(path) => setQuery({ artifact: artifact.id, file: path })} />
        )}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: delegated from the links inside, which are anchors — Enter on one fires this click too */}
        <section class="detail-content" onClick={followFileLink}>
          {onConsole ? (
            <ConsolePanel session={shownSession} worktree={shownWorktree} of={{ repoId, change: changeName }} lifecycleActionsInTimeline />
          ) : (
            <>
          {onPrompt && prompt ? <PromptContent prompt={prompt} /> : null}
          {file && (
            <div class="detail-toolbar">
              <code class="path">{file}</code>
              <label class="check">
                <input type="checkbox" checked={query.raw} onChange={(e) => setQuery({ raw: e.currentTarget.checked })} />
                raw
              </label>
            </div>
          )}
          {onPrompt && prompt ? null : listError && !listing ? (
            <div class="notice danger detail-problem">Could not read this change's artifacts: {listError}</div>
          ) : !listing ? (
            <p class="detail-hint">Loading…</p>
          ) : !file ? (
            <p class="detail-hint">This change has no artifacts yet — nothing has been written to its directory.</p>
          ) : !current ? (
            <p class="detail-hint">Loading…</p>
          ) : (
            <FileContent state={current} raw={query.raw} isTasks={selection.artifactId === "tasks"} rendered={rendered} filePath={filePath} onConfirmTask={selection.artifactId === "tasks" && !change.archived ? async (lineNumber) => { if (current.status !== "ok") throw new Error("Task content is unavailable; refresh before confirming."); await api.confirmTask(repoId, changeName, current.text, lineNumber); } : undefined} />
          )}
            </>
          )}
        </section>
      </div>
    </DetailOverlay>
    {/* Outside the panel: a dialog of its own over the detail view, whose Escape closes only this dialog. */}
    {dismissing && <DismissDialog repoId={repo.id} repoName={repo.name} change={change.name} onClose={() => setDismissing(false)} onDismissed={dismissed} />}
    {deletingFiles && <DeleteFilesDialog repoId={repo.id} repoName={repo.name} change={change.name} onClose={() => setDeletingFiles(false)} onDeleted={deletedFiles} />}
    </>
  );
}
