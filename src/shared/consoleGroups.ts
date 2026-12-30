// Console grouping and phase ordering for change sessions (reuse-change-console).
// Pure helpers shared by server and UI so console membership, execution ordering and worktree transitions never disagree.
import { sessionBranch } from "./sessionBranch.ts";
import type { ChangeSession, SessionAction } from "./types.ts";

/** Persistent console group identifier; older records without `consoleId` form a single-execution console under their own `id`. */
export function sessionConsoleId(session: Pick<ChangeSession, "id" | "consoleId">): string {
  return session.consoleId && session.consoleId.length > 0 ? session.consoleId : session.id;
}

/** 1-based execution order within a console; older records without it sort first, then by `createdAt`. */
export function sessionConsoleSequence(session: Pick<ChangeSession, "consoleSequence">): number {
  return typeof session.consoleSequence === "number" && Number.isSafeInteger(session.consoleSequence) && session.consoleSequence > 0
    ? session.consoleSequence
    : 1;
}

/** Next monotonic sequence number when appending an execution to `consoleId`. */
export function nextConsoleSequence(sessions: readonly Pick<ChangeSession, "id" | "consoleId" | "consoleSequence">[], consoleId: string): number {
  let max = 0;
  for (const session of sessions) {
    if (sessionConsoleId(session) !== consoleId) continue;
    const seq = sessionConsoleSequence(session);
    if (seq > max) max = seq;
  }
  return max + 1;
}

const activityAt = (session: Pick<ChangeSession, "lastOutputAt" | "updatedAt" | "createdAt">): string =>
  session.lastOutputAt ?? session.updatedAt ?? session.createdAt;

export interface ChangeConsoleGroup {
  consoleId: string;
  /** Executions in phase order (oldest / lowest sequence first). */
  executions: ChangeSession[];
  /** Currently running execution in this console, if any. */
  running?: ChangeSession;
  /** The execution selected by default for this console: running if present, else the latest execution in sequence. */
  current: ChangeSession;
  lastActivityAt: string;
}

/** Groups a change's sessions by console id, with ordered phase executions inside each console and most active console first. */
export function groupChangeConsoles(sessions: readonly ChangeSession[]): ChangeConsoleGroup[] {
  const byConsole = new Map<string, ChangeSession[]>();
  for (const session of sessions) {
    const id = sessionConsoleId(session);
    const list = byConsole.get(id);
    if (list) list.push(session);
    else byConsole.set(id, [session]);
  }
  const groups: ChangeConsoleGroup[] = [];
  for (const [consoleId, list] of byConsole) {
    const executions = [...list].sort(
      (a, b) => sessionConsoleSequence(a) - sessionConsoleSequence(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
    const running = executions.find((session) => session.state === "running");
    const current = running ?? executions[executions.length - 1];
    let lastActivityAt = "";
    for (const session of executions) {
      const at = activityAt(session);
      if (at.localeCompare(lastActivityAt) > 0) lastActivityAt = at;
    }
    groups.push({ consoleId, executions, ...(running ? { running } : {}), current, lastActivityAt });
  }
  return groups.sort(
    (a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running)) || b.lastActivityAt.localeCompare(a.lastActivityAt) || a.consoleId.localeCompare(b.consoleId),
  );
}

/** The managed branch an action runs on in a git repository. */
export function actionTargetBranch(action: SessionAction, change: string): string {
  return sessionBranch(action, change, { proposal: action === "draft" });
}

/** Whether starting `action` from `source` requires transitioning to a different managed worktree. */
export function needsDifferentWorktree(
  action: SessionAction,
  source: Pick<ChangeSession, "branch" | "inPlace"> | undefined,
  change: string,
): boolean {
  if (!source || source.inPlace || action === "custom") return false;
  if (!source.branch) return false;
  return source.branch !== actionTargetBranch(action, change);
}
