// Confirmation before a managed phase handoff interrupts a running agent in a different worktree.
// Nothing in the previous worktree is removed or modified; its files, branch, transcript and pull request stay intact.
import { useEffect, useRef } from "preact/hooks";
import type { ConsoleHandoffMode } from "../shared/types.ts";

export function PhaseHandoffDialog({
  change,
  sourceBranch,
  sourceActionLabel,
  targetBranch,
  actionLabel,
  consoleMode,
  warning,
  onAnswer,
}: {
  change: string;
  sourceBranch?: string;
  sourceActionLabel: string;
  targetBranch: string;
  actionLabel: string;
  consoleMode: ConsoleHandoffMode;
  warning?: string;
  onAnswer: (ok: boolean) => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Cancel takes focus so Enter on an unread confirmation does not interrupt a running agent.
  useEffect(() => cancelRef.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onAnswer(false);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onAnswer]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: backdrop click cancels; Escape and Cancel are keyboard equivalents
    <div
      class="overlay end-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onAnswer(false);
      }}
    >
      <div class="dialog end-dialog" role="alertdialog" aria-modal="true" aria-labelledby="phase-handoff-title" aria-describedby="phase-handoff-body">
        <strong id="phase-handoff-title">
          End the running {sourceActionLabel.toLowerCase()} agent for <span class="mono">{change}</span>?
        </strong>
        <div id="phase-handoff-body" class="dialog-body">
          {warning && <div class="notice warn">{warning}</div>}
          <div class="hint">
            {consoleMode === "continue" ? (
              <>
                {actionLabel} will continue this console in <span class="mono">{targetBranch}</span>.
              </>
            ) : (
              <>
                {actionLabel} will open a fresh console in <span class="mono">{targetBranch}</span>.
              </>
            )}{" "}
            The previous transcript{sourceBranch ? <> and <span class="mono">{sourceBranch}</span> worktree, uncommitted files, branch and pull request</> : " and worktree"} remain preserved.
          </div>
        </div>
        <div class="row">
          <button type="button" class="btn sm ghost" ref={cancelRef} onClick={() => onAnswer(false)}>
            Cancel
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" class="btn sm primary" onClick={() => onAnswer(true)}>
            {consoleMode === "continue"
              ? `End agent and ${actionLabel.toLowerCase()}`
              : `End agent and open fresh console`}
          </button>
        </div>
      </div>
    </div>
  );
}
