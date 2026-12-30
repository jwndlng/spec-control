// The Help view's text: built into the UI bundle, so it shows without a request — also when the server is gone.
// Keep it true to the dashboard: a change that alters behaviour described here updates this file too (CONTRIBUTING.md).
// Examples use made-up names and paths only.
import { type ComponentChildren, Fragment, type VNode } from "preact";
import codexActivityHooks from "./codexActivityHooks.json";
import { STAGE_COLUMN, type Stage } from "../shared/types.ts";
import { followInApp, hrefWithQuery } from "./url.ts";

/** An in-app link: a real link (opens in a new tab with a modifier), navigating in place on a plain click. */
export function AppLink({ path, query = "", children }: { path: string; query?: string; children: ComponentChildren }) {
  return (
    <a href={hrefWithQuery(path, query)} onClick={(e) => followInApp(e, path, query)}>
      {children}
    </a>
  );
}

/**
 * What each board column means. A `Record` over every stage, so a column added to the board without an explanation
 * here fails type checking.
 */
export const COLUMN_HELP: Record<Stage, string> = {
  backlog: "A change whose directory exists, but none of its planning artifacts (proposal, specs, design, tasks) is written yet.",
  drafts: "Some planning artifacts are written, but not yet every one needed to implement. The card's bar shows how many.",
  unknown: "The dashboard could not tell which artifacts the change has — for example an unknown schema. The column only appears while a change is in it.",
  ready: "Every artifact needed to implement is written and no task is ticked yet: ready to implement. Which ones are needed is up to the schema (its apply.requires) — for spec-driven only tasks, so a design is optional.",
  implementing: "At least one task in tasks.md is ticked, or marked as needing you (- [~]), and others are still open (- [ ]).",
  done: "Every task is ticked (- [x]) or needs you (- [~]). With tasks that need you, the card says how many and Validate is recommended; the change is ready to archive either way.",
  archived: "The change was moved to openspec/changes/archive/, on the main checkout or on a worktree's branch that is not merged yet.",
};

export interface HelpSection {
  /** Part of the deep-link contract: /help?section=<id>. */
  id: string;
  title: string;
  body: () => VNode;
}

const ColumnGlossary = () => (
  <dl class="help-glossary">
    {(Object.keys(STAGE_COLUMN) as Stage[]).map((stage) => (
      <Fragment key={stage}>
        <dt>{STAGE_COLUMN[stage]}</dt>
        <dd>{COLUMN_HELP[stage]}</dd>
      </Fragment>
    ))}
  </dl>
);

export const HELP_SECTIONS: readonly HelpSection[] = [
  {
    id: "getting-started",
    title: "Getting started",
    body: () => (
      <>
        <p>
          Spec Control shows the OpenSpec changes of the repositories on this machine. It finds them under the folders you
          tell it about, and reads them; it does not need a server, an account or a network.
        </p>
        <p>
          On the first start, <strong>setup</strong> walks you through the essentials: where your projects live, which agent
          to use, and a check of the tools Spec Control relies on, with the commands to install whatever is missing. Every
          step can be skipped, and <strong>Run setup again</strong> above opens it once more. By hand, it comes down to this:
        </p>
        <ol>
          <li>
            In <AppLink path="/settings" query="?section=roots">Settings → Workspace roots</AppLink>, add the folder your
            repositories live in, such as <code>~/Workspace</code>.
          </li>
          <li>
            Open <AppLink path="/">Projects</AppLink>. Repositories that use OpenSpec are listed under Unmanaged projects;
            <strong> Enable</strong> starts tracking one, and its changes appear on the boards.
          </li>
          <li>
            Projects on GitHub? <strong>Add from GitHub</strong> on the projects overview, or in setup, clones the ones you
            choose into a workspace root with git. The clones run in the background: Unmanaged projects, and setup's last
            step, show each one's progress, and <strong>Cancel</strong> stops one. A clone that uses OpenSpec is tracked once
            it has finished.
          </li>
          <li>
            A git repository that does not use OpenSpec yet offers <strong>Integrate</strong>: your agent runs{" "}
            <code>openspec init</code> in it, and the dashboard tracks it once <code>openspec/config.yaml</code> exists. This
            needs agent sessions to be on.
          </li>
          <li>
            <strong>Update OpenSpec setup</strong> in an OpenSpec project's settings opens its existing project console with a
            request you can review, copy and send to add tools such as Codex or refresh instructions. It asks the agent to
            preserve existing tools and content and ask what you want to add. Nothing is sent automatically; the agent
            edits the project folder directly, with its normal permissions. In the demo, the console is simulated.
          </li>
          <li>
            <strong>New change</strong> on a board creates <code>openspec/changes/&lt;name&gt;/</code>, optionally with a
            prompt, and stages it. Nothing is committed. A name uses letters, digits, <code>.</code>, <code>-</code> and{" "}
            <code>_</code>, at most 128 of them; it must not start with <code>.</code> or <code>-</code>, contain{" "}
            <code>..</code> or end in <code>.</code> or <code>.lock</code> (git could not branch it), and{" "}
            <code>archive</code> is reserved for archived changes.
          </li>
          <li>
            <strong>Import from issues</strong> on a project's board lists its open GitHub issues; check the ones you want
            and each becomes a change, named after its title (you can rename it), with the issue's text as its prompt and an{" "}
            <code>issue.yaml</code> recording where it came from. The card then links to the issue, and an issue already
            imported is marked so it is not imported twice.
          </li>
        </ol>
      </>
    ),
  },
  {
    id: "board",
    title: "The board",
    body: () => (
      <>
        <p>
          <AppLink path="/board">All changes</AppLink> is one Kanban board across every tracked project; each project also
          has a board of its own, opened from its row on Projects. Changes in git worktrees count too, so work shows up
          before it is merged. A change's column follows from its files alone — which artifacts are written and how many
          tasks are ticked — so it moves by itself as you or your agent work.
        </p>
        <ColumnGlossary />
        <p>
          The filter bar narrows the board to some projects or to a search over change and project names, and keeps your
          choice in the URL, so a filtered board can be bookmarked or shared. <strong>Show running</strong> in the
          filter bar on All changes and project boards keeps only changes with a running agent session, including archive
          sessions and agents waiting for input or quiet. It combines with search, project selection and archive visibility;
          running sessions still count with the Activity threshold and Hide merged. Clear filters turns it off.
        </p>
        <p>
          Open a dropdown with a click or Enter, Space or Arrow Down. Arrow keys move through choices; Home and End jump
          to the first and last enabled choice, and Enter commits it. Short lists also let you type to jump by name. Lists
          of eight or more choices open a local search field. Escape closes without changing the value; Tab closes and
          continues through the form. Browsing or searching never saves a setting.
        </p>
        <p>
          A card is tinted as <strong>working</strong> while an agent works on its change, and also while the change's pull
          request is open but not ready yet — a draft, a conflict, failing or running checks — whether or not an agent still
          runs. Its badge says why, for example <code>PR #125 · checks running</code>; once every check is green and the
          branch merges cleanly it reads <code>ready</code> and the tint ends. Its name sweeps only while something is still
          being worked out on GitHub. The tint never changes the column, the progress or what you can start.
        </p>
        <p>
          A task marked <code>- [~]</code> in tasks.md <strong>needs you</strong>: the agent did every part of it it can,
          and what is left is yours — a result to check, or a step only you can carry out, such as entering a secret,
          signing in to an account or trying it on a real device. What exactly is on the task's own line. A card with such
          tasks shows a <strong>Needs you</strong> badge, for example <code>2 need you</code>; hover it to read what to
          check or do, or activate it to open the change's tasks, where the same list comes first. You confirm them with{" "}
          <strong>Validate</strong> or when archiving; the dashboard never ticks a box itself.
        </p>
      </>
    ),
  },
  {
    id: "detail",
    title: "A change in detail",
    body: () => (
      <p>
        <strong>Show details</strong> on a card opens the change's proposal, design, specs and tasks over the board.{" "}
        <kbd>Esc</kbd> closes it and brings you back to the board as you left it. A change you are not going ahead with can
        be <strong>dismissed</strong> from there: the confirmation lists every file and says which ones git can restore.
      </p>
    ),
  },
  {
    id: "agent-sessions",
    title: "Agent sessions",
    body: () => (
      <>
        <p>
          Off by default. Turn them on, and pick your agent CLI, in{" "}
          <AppLink path="/settings" query="?section=agents">Settings → Agent sessions</AppLink>.
        </p>
        <ul>
          <li>
            A card offers one recommended action for its column — <strong>Draft artifacts</strong>, <strong>Implement</strong>,{" "}
            <strong>Validate</strong> or <strong>Archive</strong> — and the arrow beside it opens a menu with every other
            action the change allows, such as <strong>Draft artifacts</strong> for a design on a ready change. A starter
            runs your agent in a git worktree of its own, on its own branch, under <code>~/.spec-control/worktrees/</code>;
            your main checkout is not touched. Once implementation started, <strong>Draft artifacts</strong> is no longer
            offered. Choose <strong>Custom session</strong> from the menu at any active stage, including while waiting on dependencies, to start without an opening prompt and write your own first instruction.
          </li>
          <li>
            OpenSpec starters check workflow instructions in the session's own checkout. When a project workflow file is
            available, the starter names its exact path; otherwise the dashboard uses an OpenSpec CLI fallback and supplies its
            schema, task state and context. If neither is available, the launch explains the missing setup and points to
            <strong> Project settings → Update OpenSpec setup</strong>. The dashboard never installs global skills or copies
            untracked instructions from the main checkout.
          </li>
          <li>
            While the change has an open pull request, that pull request decides what is recommended:{" "}
            <strong>Resolve conflicts</strong> when it conflicts, <strong>Merge</strong> when it is ready (which opens the
            console of the session that shipped it, or the pull request on GitHub), <strong>Implement</strong> when its
            checks fail — <strong>Fix checks</strong> on a finished change — and otherwise a note saying what it waits for.
            The menu still offers everything.
          </li>
          <li>
            The agent's terminal is the <strong>Console</strong> tab of the change's detail view. What it changes is decided by
            its own permission prompts. A change has one running session at a time: while it runs, the timeline shows its
            session badge instead of starters; use the timeline for the next lifecycle action. When the next phase needs a
            different managed worktree (such as Drafts to Implementing or Implementing to Archived) and a console already
            exists, the primary phase action continues that console and its action menu offers opening a fresh console.
            Both choices start the new phase in its own verified worktree and confirm before interrupting a running agent,
            keeping the previous transcript, worktree, uncommitted files, branch and pull request intact. If the agent
            profile cannot resume that exact conversation across worktrees, a new conversation starts with the phase
            prompt while keeping the previous transcript reachable. The Console tab holds the terminal and selected
            session's maintenance actions. Its compact header keeps the agent, project, branch and session/work status at
            the left, with End session and Open in editor at the right; the terminal gets at least 80% of the panel
            height. Agent and permission settings stay behind the collapsed Console settings gear.
          </li>
          <li>
            Change details show Backlog, Drafts, Ready, Implementing, Done and Archived in a lifecycle timeline. Smaller
            milestones follow the repository's schema and show local artifact and task progress. Phase actions sit beneath
            the step they advance, and a compact confirmation appears in a phase that needs completion evidence. During drafting, the timeline shows document progress. Once the required documents are ready, expand <strong>Open proposal PR manually</strong> if you need to confirm completion yourself. Open Drafts to read the planning document names and jump to an available file.
            Each pull request appears under the phase that created it. Pending checks update there, and a merged implementation
            can still have an archive to deliver. Merge the implementation pull request and make sure the default branch has
            it locally before starting Archive; if a handoff fails after stopping the previous agent, retry directly at that
            checkpoint while keeping the previous transcript reachable. Choose Answer agent to return to a question in this change’s console.
            The selected session's actions are directly available in the Console header, with an accessible actions label
            and no visible heading. Console shows that session’s path and work status. When a linked checkout supplies the artifacts, the copy icon beside its path in the change header copies the path itself.
            Implementing shows the recorded model when available.
          </li>
          <li>
            In the demo, <strong>idempotency-keys</strong> shows a proposal waiting on PR #42, <strong>deprecate-v1-auth</strong>
            shows a blocked implementation delivery with its recovery option, and <strong>add-rate-limiting</strong> shows a
            continued change console spanning Drafts and Implementing while letting you try continuing or opening a fresh
            console from a phase action menu. These examples keep local task progress separate from GitHub delivery state.
            <figure class="help-lifecycle-figure" aria-labelledby="help-lifecycle-caption">
              <ol aria-label="Lifecycle phases">
                <li>Backlog</li><li>Drafts</li><li>Ready</li><li>Implementing</li><li>Done</li><li>Archived</li>
              </ol>
              <p role="status">Example delivery: Implementation · Blocked · GitHub has not confirmed the checkpoint.</p>
              <figcaption id="help-lifecycle-caption">Local phase progress and remote delivery status are shown separately.</figcaption>
            </figure>
          </li>
          <li>
            <strong>Permission profile for this change</strong> is in the Console tab's collapsed Console settings gear,
            alongside the change agent setting.
            Choose <strong>Inherit from project</strong> to use the project profile, then the global default, then Minimum;
            choosing a profile overrides only this change. Saving… and Saved announce progress; a refused save shows its
            reason and keeps the previous selection so you can retry. Changes apply on the next session start. When a running
            session uses a different profile, the control names both profiles; it leaves that session running unchanged.
          </li>
          <li>
            Choose a <strong>Default model</strong> in Settings → Agent sessions, a profile's <strong>Model</strong>, or its expandable{" "}
            <strong>Phase models</strong>. A phase inherits the profile model, then the global default; leaving all three empty uses the CLI default. Models
            apply on session start; running sessions keep theirs. Fast-forward uses the profile or global model throughout. Custom command arguments can contain{" "}
            <code>{"{model}"}</code>; otherwise the dashboard adds <code>--model</code> followed by the model name.
          </li>
          <li>
            <strong>Open in editor</strong> is at the top right of the Console header beside End session, without a visible heading. In Open work,
            it remains beside <strong>Copy cd</strong>. It opens the
            folder the change's agent works in — its worktree, or the project folder for a session without one — in your
            editor. It runs VS Code's <code>code</code> unless you set another <strong>Editor command</strong> under{" "}
            <AppLink path="/settings" query="?section=agents">Settings → Agent sessions</AppLink>, one argument per line,
            with <code>{"{path}"}</code> where the folder goes (otherwise it is added last) — for example{" "}
            <code>zed</code>, or <code>open</code>, <code>-a</code>, <code>Visual Studio Code</code>,{" "}
            <code>{"{path}"}</code>. If <code>code</code> is not found, run <strong>Shell Command: Install 'code' command in
            PATH</strong> from VS Code's command palette. The editor is yours: the dashboard only starts it.
          </li>
          <li>
            Ship first reads tasks from the session checkout. Unfinished or unreadable tasks offer <strong>Finish tasks</strong>, <strong>Ship anyway</strong> and Cancel. For a verified, complete task list, <strong>Mark all complete and Ship</strong> records every remaining task as done and ships the branch.
            Finish tasks does not ship. Ship anyway keeps unresolved markers for PR-dependent checks and withholds docs auto-merge. Automatic merging of implementation and archive PRs waits until every task is marked complete; proposal PRs can still merge before implementation.
            For an archived change with unresolved tasks, explicitly accept archive publication in Change details; the markers stay unresolved and the archive PR is never auto-merged.
            After a linked implementation PR merges, <strong>Finish checks</strong> on the card and Console tab asks the agent to verify actual evidence and prepare a follow-up PR; cached merge status never completes a task.
            Fast-forward includes the same completion instructions and automatically ships only when every task is marked complete.
            <strong>Ship</strong> commits, pushes and opens the pull request on the server, after the task review. <strong>Finish tasks</strong> and <strong>Finish checks</strong> send requests to the agent; they do not ship.
            Managed Draft, Implement and Archive checkpoints are verified against the current action and worktree before delivery. Their delivery status and available retry appear in change details; the board's Ready, Done and Archived stages describe local repository content and do not prove that GitHub has a pull request.
            Draft artifacts prepares `openspec/changes/&lt;change&gt;/pull-request.md`, Implement updates it with delivered behavior and checks run, and Ship uses it as the body of a new pull request. Older changes without the file get a short fallback; an existing pull request is left alone.
            While Ship runs, its status reports the server-observed step. A failed Ship keeps verified commit or push progress and can be retried; after a reload, the status and pull request link are recovered from the session. A timed-out remote operation is marked unknown until retry reconciles its outcome.
            <strong>Resolve conflicts</strong> asks the agent to bring the branch up to date.
            An archived card whose work is still pending offers <strong>Continue archive</strong> to open its console:
            resume its session to review unfinished tasks, or use <strong>Ship</strong> to open its pull request.
          </li>
          <li>
            <strong>Resolve conflicts</strong> is offered when the session's worktree no longer merges as of your last fetch,
            or when GitHub reports the change's open pull request as conflicting as of the last pull-request refresh — the
            change detail says which, and <strong>push pending</strong> when the worktree has commits GitHub has not seen.
            If the worktree is gone, it starts a session on the pull request's own branch, so the fix lands in that pull
            request. Pull requests from forks are not supported, and the dashboard fetches nothing for it.
          </li>
          <li>
            <strong>Draft artifacts</strong> always works on a branch of its own, <code>docs/&lt;change&gt;</code>, and asks the agent to open the proposal as a pull request of its own once
            every artifact is written; the card labels it <strong>Proposal</strong>. Proposal merging follows its standard policy regardless of Docs auto-merge; that setting applies to other documentation and archive checkpoints. Its console offers the next step as{" "}
            <strong>End proposal session and implement</strong>: that session ends — its worktree and branch are kept, and
            you are asked first only while the proposal is not pushed — and <strong>Implement</strong> starts on{" "}
            <code>feat/&lt;change&gt;</code>, from the proposal while that is not merged yet. Once the proposal's pull
            request is ready, the <strong>Merge</strong> prompt for it goes to the Implement session.
          </li>
          <li>
            <strong>Fast-forward</strong>, in the menu beside <strong>Draft artifacts</strong> on a change that is not planned yet,
            asks the agent to write the artifacts, implement the change and open a pull request in one go, without
            stopping for your review — the pull request is the only review, and it is never merged for you. It asks you
            to confirm first; <strong>Don't show this warning again</strong> skips that, and{" "}
            <AppLink path="/settings" query="?section=agents">Settings → Agent sessions</AppLink> brings it back.
          </li>
          <li>
            In a change's <strong>Console</strong> tab, use the <strong>×</strong> beside an ended session in the session list
            to remove its record and stored output. Its worktree and branch are kept. Running sessions have no removal control.
          </li>
          <li>
            <strong>Open work</strong> in the top bar lists running agents and worktrees that still hold something. Its waiting count brings sessions that need an answer to the top.{" "}
            Archived changes whose pull request or session worktree is merged offer <strong>End session</strong> beside
            their running session badge on the board; it opens the same confirmation as the Console tab. <strong>End session</strong> stops an agent and, by default, pulls the repository and — when nothing would be
            lost — removes its worktree; clear either box before confirming to skip it. Confirmed worktree cleanup continues
            in the background so you can keep working immediately; while running, the session shows <em>cleaning up…</em>,
            and its completion, kept worktree, or failure is reported on the card and console. Once the change is archived and
            merged, it offers <strong>Clean up leftovers</strong> instead: the session's worktree and whatever else of the
            change is left over go in the same confirmation, after a copy of their uncommitted files is kept. It is selected
            unless a file outside the change would be deleted.
          </li>
          <li>
            Once a session's own pull request is seen merged, its agent ends automatically when its worktree is clean
            and holds no work beyond that pull request. Its worktree is removed when safe, its branch is kept, and you
            can resume the session. Switch this off with <strong>End sessions whose pull request merged</strong> in{" "}
            <AppLink path="/settings" query="?section=agents">Settings → Agent sessions</AppLink>.
            Docs auto-merge still ends its own merged sessions when this is off.
          </li>
          <li>
            The <strong>Console</strong> button in the top bar opens your agent outside every change, in a console folder of its
            own. Which agent that is — your default agent unless you pick another — is set under Settings → Agent sessions →
            Console.
          </li>
          <li>
            Each project's <strong>console</strong> button — on its overview row or tile and on its board — opens its agent
            in the project's own folder, for anything that is not a change. It works there directly, with no branch and no
            undo. The session that set a new project up shows here until you start a new console.
          </li>
          <li>
            A project's settings dialog can save literal <strong>Custom commands</strong> for that project's agent sessions.
            Prefixes match the command and trailing arguments, apply on the next explicit start or resume, and do not
            change a running agent. The list never grants protected commands or bypasses merge and cleanup gates. Commands
            execute repository code; the validator does not sandbox scripts. The minimum profile leaves them inactive,
            and runtimes without session command filtering show an unsupported notice.
          </li>
          <li>
            With more than one agent profile, a change's Console settings gear lets you choose an agent for its next session.
            Choose Project agent to return to the project's choice. A running session keeps its original agent.
          </li>
        </ul>
        <p>
          In a tracked folder that is not a git repository, the agent works in the folder itself, with no branch and no
          undo. So it does in a git repository with no commit yet, such as a new project: there is nothing to branch from,
          so the agent works in the checkout. Once the repository has a commit, new sessions get their own worktree.
        </p>
        <p>
          A running session's badge is a guess from its terminal: <strong>working</strong> while it prints,{" "}
          <strong>may need you</strong> once it has been silent for 20 seconds. Opening, resizing or focusing a console
          does not count as the agent printing. For a badge that knows, let your agent report its state: every session
          gets the variable <code>SPEC_CONTROL_STATE_FILE</code>, naming a file the dashboard reads. Write{" "}
          <code>waiting</code> or <code>working</code> into it from your agent's own hooks — for example{" "}
          <code>echo waiting &gt; "$SPEC_CONTROL_STATE_FILE"</code> when it finishes a turn or asks for permission, and{" "}
          <code>echo working &gt; "$SPEC_CONTROL_STATE_FILE"</code> when you submit a prompt. While the report says{" "}
          <code>waiting</code>, the badge reads <strong>waiting for you</strong> until you type into the session. The file
          is under <code>~/.spec-control/sessions/</code>. New hooks should use <code>SPEC_CONTROL_ACTIVITY_FILE</code> so phase completion can be reported independently.
        </p>
        <details>
          <summary>Report Codex approval requests and questions</summary>
          <p>Merge these events into the hooks object in <code>~/.codex/hooks.json</code>. Review them in Codex with <code>/hooks</code> and start a new dashboard session.</p>
          <pre>{JSON.stringify(codexActivityHooks, null, 2)}</pre>
        </details>
      </>
    ),
  },
  {
    id: "keeping-current",
    title: "Keeping repositories current",
    body: () => (
      <ul>
        <li>
          <strong>Pull</strong> fetches and fast-forwards a repository's main checkout; <strong>Pull all</strong> on Projects
          does it for every repository. It never merges, rebases, stashes or switches branches.
        </li>
        <li>
          <strong>Auto fetch</strong>, a project's own setting on Projects, fetches its remote every minute unless you pick
          another interval — from every 15 seconds to every hour — or switch it off, so a branch whose pull request merged
          shows as merged without a pull. It only fetches: the checkout itself changes only when you Pull. Beside Pull on Projects, and in the quick view under a board's title, you see when the
          project was last fetched, and why if an automatic fetch failed; the board's <strong>Details</strong> shows the exact time and the
          interval.
        </li>
        <li>
          <strong>Clean up</strong> on a repository's board removes leftover worktrees and local branches after confirmation.
          Active changes, dirty worktrees, running sessions and external locks are kept. Recent work needs sufficient merge
          evidence; old unrelated work remains eligible. Alongside local ancestry and file-content comparisons, a fresh
          cached merged PR can prove the exact branch head merged when its merge commit is in the local base. Cleanup
          fetches nothing: use <strong>Pull</strong> to update the base and refresh <strong>Pull requests</strong> for current
          evidence. Kept branches explain the blocker and next step, and show the evidence age when available.
          A branch held by a stale worktree record can go in the same confirmation as pruning that record;
          selecting the branch selects pruning, and the branch is checked again after pruning.
        </li>
        <li>
          In a board's <strong>Details</strong>, every worktree whose branch belongs to no active change is marked{" "}
          <em>no active change</em>, and <strong>Delete…</strong> beside a worktree deletes it with its branch even when
          they hold unfinished work — after showing what would be lost, asking you to confirm, and copying the uncommitted
          files to <code>~/.spec-control/branch-backups/</code>.
        </li>
        <li>
          A card marked <strong>Stale</strong> holds work that already landed while the board still shows something
          unfinished; hover the badge for the reason. An archive committed on a branch that never reached the default
          branch is offered <strong>Carry over archive</strong> in the change's detail — an archive session that
          cherry-picks that commit instead of archiving again. A change that is archived and merged on the default branch
          but still has a worktree, a local branch or an uncommitted copy in the main checkout left over is offered{" "}
          <strong>Clean up leftovers…</strong>: it lists them with their uncommitted files, copies those to{" "}
          <code>~/.spec-control/branch-backups/</code>, and removes them on one confirmation. Remote branches are never
          touched.
        </li>
        <li>
          <strong>Refresh</strong> scans now; the clock beside it repeats that at an interval you choose. Scanning only
          reads.
        </li>
      </ul>
    ),
  },
  {
    id: "pull-requests",
    title: "Pull requests",
    body: () => (
      <p>
        <AppLink path="/pull-requests">Pull requests</AppLink> lists the open pull requests of your tracked GitHub
        repositories, and those merged or closed in the last week. It reads them with your own GitHub CLI (
        <code>gh</code>), signed in with <code>gh auth login</code>, only when you open a view that shows them or press
        Refresh — and while an open board shows a pull request that is not ready yet: then that board asks again for those
        projects on its own, every minute while checks run, every five minutes while it waits on a draft, a conflict or a
        failing check, and not at all while the tab is hidden. A card shows its change's pull request by head branch: the
        branch the agent recorded for the change when it shipped, else exactly <code>feat/&lt;change&gt;</code>,{" "}
        <code>chore/archive-&lt;change&gt;</code> or the branch of the worktree the change is in — never a branch that
        merely contains the change's name. <strong>Import from issues</strong> reads a project's open
        issues the same way, only when you open it or press its Refresh. Nothing is ever changed on GitHub. Without{" "}
        <code>gh</code> the view says so and everything else works.
      </p>
    ),
  },
  {
    id: "what-it-writes",
    title: "What the dashboard changes",
    body: () => (
      <>
        <p>
          The dashboard reads your repositories; scanning, polling and discovery write nothing and contact no remote. It
          changes a repository only when you click something:
        </p>
        <ul>
          <li>Pull, New change, Import from issues, Dismiss, Delete change files, Clean up, deleting a branch and applying shared config, each on the repository you chose;</li>
          <li>creating and removing an agent session's worktree;</li>
          <li>fetching a project's remote every minute, or on the interval you set, unless you switched its Auto fetch off — refs only, never its files.</li>
        </ul>
        <p>
          <strong>Dismiss</strong> hides an active change from the board and keeps its files and agent running; use{" "}
          <strong>Show dismissed</strong> and <strong>Restore</strong> to bring it back. Removing an ended session's{" "}
          record with <strong>×</strong> in its Console tab removes that session record and stored output, but keeps its
          worktree and branch. <strong>Delete change files</strong> separately removes only the confirmed main-checkout
          change directory and stages that removal; linked copies remain. <strong>Clean up</strong> removes session
          worktrees or archived leftovers only through its own confirmation.
        </p>
        <p>
          Its own state — configuration, activity history, session records — lives in <code>~/.spec-control/</code>. It
          listens on <code>127.0.0.1</code> only. Theme, auto-refresh and whether you saw the tour are kept in this browser.
        </p>
        <p>
          Once a day it asks github.com for the tag of its own latest release — one request carrying only the version you
          run — and shows a banner when a newer one exists. Nothing is downloaded or installed: to update, replace the
          binary or the app, and your settings and sessions stay. Turn it off in{" "}
          <AppLink path="/settings" query="?section=updates">Settings → Updates</AppLink>.
        </p>
      </>
    ),
  },
  {
    id: "troubleshooting",
    title: "Troubleshooting",
    body: () => (
      <ul>
        <li>
          A warning badge in the top bar names what is missing on this machine; the details and how to fix each are in{" "}
          <AppLink path="/settings" query="?section=environment">Settings → Environment</AppLink>.
        </li>
        <li>A red badge with a project's name means its last scan failed; hover it for the reason.</li>
        <li>
          A project missing from the board may be disabled or ignored: look under Unmanaged projects on{" "}
          <AppLink path="/">Projects</AppLink>.
        </li>
      </ul>
    ),
  },
];

export const HELP_SECTION_IDS = HELP_SECTIONS.map((s) => s.id);
