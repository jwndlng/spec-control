// Agent profiles (design.md D16): an agent is a command line plus opening prompts. Nothing here knows any vendor.
import { TASK_COMPLETION_INSTRUCTION, SHIP_COMPLETION_INSTRUCTION, AUTO_MERGE_DOCS_ARCHIVE_INSTRUCTION, AUTO_MERGE_DOCS_INSTRUCTION, AUTO_MERGE_DOCS_PROPOSAL_INSTRUCTION, PROPOSAL_TITLE_CONVENTIONAL, PROPOSAL_TITLE_PLAIN, CARRY_OVER_ARCHIVE_PROMPT, CONVENTIONAL_COMMITS_SHIP_SENTENCE, DEFAULT_INTEGRATE_PROMPT, DEFAULT_MERGE_PROMPT, DEFAULT_RESOLVE_CONFLICTS_PROMPT, DEFAULT_SHIP_PROMPT, FAST_FORWARD_CONTINUE_SENTENCE, FAST_FORWARD_SHIP_SENTENCE, fastForwardAvailable, mergeTargetSentence, proposalHandoverSentence, REMOVE_DUPLICATE_DIFFERING_SENTENCE, REMOVE_DUPLICATE_IDENTICAL_SENTENCE, REMOVE_DUPLICATE_PROMPT, resolveConflictsTargetSentence, type AgentAvailability, type ChangeSession, type DuplicateAfterArchive, type AgentProfile, type Config, type PrTitleConvention, type PromptKey, type PullRequest, type RepoConfig, type SessionAction, type StrandedArchive } from "../../shared/types.ts";
import { AGENT_PRESETS } from "../../shared/agentDefaults.ts";
import { proposalBranch } from "../../shared/sessionBranch.ts";
import { whichOnPath } from "../paths.ts";
import { isBranchName } from "../cleanup.ts";
import { CHANGE_NAME } from "../source.ts";
import { changeAgentFor } from "../../shared/changeAgent.ts";

export function agentFor(config: Config, repo: RepoConfig, change?: string): AgentProfile | undefined {
  if (change !== undefined) return changeAgentFor(config, repo, change);
  const agents = config.agentSessions.agents;
  return agents.find((a) => a.id === repo.agent?.agentId) ?? agents.find((a) => a.id === config.agentSessions.defaultAgent);
}

/** Phase overrides apply only to their starter; other actions inherit the profile/global model. */
export function resolveModel(config: Config, agent: AgentProfile, action?: SessionAction): string | undefined {
  const phase = action && action !== "fastForward" && action !== "custom" ? agent.phaseModels?.[action] : undefined;
  return phase ?? agent.model ?? config.agentSessions.defaultModel;
}

export function availability(config: Config): AgentAvailability[] {
  return config.agentSessions.agents.map((agent) => {
    const path = whichOnPath(agent.command[0]);
    return { id: agent.id, name: agent.name, available: path !== undefined, path };
  });
}

/**
 * Whether the executable of each preset that is not configured yet is on this machine, so Settings can list the found
 * ones first. A hint for the user's choice only: nothing is ever added because it was found. The presets are data.
 */
export function presetAvailability(config: Config): AgentAvailability[] {
  const configured = new Set(config.agentSessions.agents.map((a) => a.id));
  return AGENT_PRESETS.filter(({ profile }) => !configured.has(profile.id)).map(({ profile }) => {
    const path = whichOnPath(profile.command[0]);
    return { id: profile.id, name: profile.name, available: path !== undefined, path };
  });
}

/**
 * A prompt plus the profile's additional instructions for the same key. One line, always: a prompt may be typed into a
 * terminal, where a line break would submit it early, so whitespace in the suffix is collapsed before it is appended.
 */
function compose(agent: AgentProfile, key: PromptKey, prompt: string): string {
  const suffix = agent.promptSuffixes?.[key]?.trim().replace(/\s+/g, " ");
  return suffix ? `${prompt} ${suffix}` : prompt;
}

/**
 * The opening prompt for a starter, or undefined when this agent has none (the starter is then not offered).
 * Branch recording, PR creation and docs auto-merge are handled deterministically on the server, so no git or PR suffixes are appended.
 */
export interface OpeningPromptOptions {
  /** The two resolved candidates for Draft to classify; absent unless both are distinct and configured. */
  implementModelCandidates?: { draft: string; implement: string };
  /** Kept for callers that supply their proposal context. */
  proposal?: boolean;
  convention?: PrTitleConvention;
}

export function openingPrompt(agent: AgentProfile, action: SessionAction, change: string, options?: OpeningPromptOptions): string | undefined {
  if (action === "custom") return undefined;
  if (action === "fastForward") return fastForwardPrompt(agent, change);
  const template = agent.prompts[action];
  // Checked before the suffix: additional instructions are an addition, never a prompt of their own, so they never make
  // a starter available (agent-sessions spec).
  if (!template) return undefined;
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  const prompt = compose(agent, action, template).replaceAll("{change}", change);
  const candidates = options?.implementModelCandidates;
  if (action !== "draft" || !candidates || candidates.draft === candidates.implement) return prompt;
  return `${prompt} Assess implementation complexity: choose ${candidates.draft} for work needing deeper reasoning or ${candidates.implement} for straightforward work, then record that exact choice as spec-control.implement-model in openspec/changes/${change}/.openspec.yaml without changing any other marker fields.`;
}

/** The proposal instruction with its title: the project's declared convention decides which, the change name fills it. */
export function proposalInstruction(change: string, convention: PrTitleConvention | undefined): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  const title = (convention === "conventional-commits" ? PROPOSAL_TITLE_CONVENTIONAL : PROPOSAL_TITLE_PLAIN).replaceAll("{change}", change);
  return AUTO_MERGE_DOCS_PROPOSAL_INSTRUCTION.replaceAll("{title}", title);
}

/** A branch as `for-each-ref` shortens it, local or remote-tracking; nothing option-like or with `..` reaches a prompt. */
const BRANCH_TEXT = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/**
 * The carry-over archive prompt (stale-changes spec): the fixed text with the change, the stranded commit, its branch
 * and the default branch filled in. Every value is re-checked here, so nothing malformed is ever typed into an agent.
 */
export function carryOverPrompt(change: string, stranded: StrandedArchive, base: string | undefined): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  if (!/^[0-9a-f]{40}$/.test(stranded.commit)) throw new Error("invalid commit");
  for (const branch of [stranded.branch, base]) if (branch !== undefined && (!BRANCH_TEXT.test(branch) || branch.includes(".."))) throw new Error("invalid branch name");
  return CARRY_OVER_ARCHIVE_PROMPT.replaceAll("{change}", change).replaceAll("{commit}", stranded.commit).replaceAll("{branch}", stranded.branch).replaceAll("{base}", base ?? "the default branch");
}

/** A path from git as it may be typed into an agent: no control character (a newline would be an Enter), nothing climbing out. */
function isPathText(path: string): boolean {
  if (path === "" || path.split("/").includes("..")) return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * The remove-duplicate prompt (stale-changes spec): the fixed text with the change, its directory, the archive directory,
 * the default branch and the differing paths of the scan filled in. Every value is re-checked here.
 */
export function removeDuplicatePrompt(
  change: string,
  duplicate: Pick<DuplicateAfterArchive, "archive" | "differing" | "differingCount">,
  layout: { changesDir: string; archiveDir?: string },
  base: string | undefined,
): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  const date = /^(\d{4}-\d{2}-\d{2})-(.+)$/.exec(duplicate.archive);
  if (!date || date[2] !== change || !layout.archiveDir) throw new Error("invalid archive directory");
  if (base !== undefined && (!BRANCH_TEXT.test(base) || base.includes(".."))) throw new Error("invalid branch name");
  for (const path of [layout.changesDir, layout.archiveDir, ...duplicate.differing]) if (!isPathText(path)) throw new Error("invalid path");
  const changeDir = `${layout.changesDir}/${change}`;
  const more = duplicate.differingCount - duplicate.differing.length;
  const paths = `${duplicate.differing.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return REMOVE_DUPLICATE_PROMPT.replaceAll("{differing}", duplicate.differing.length > 0 ? REMOVE_DUPLICATE_DIFFERING_SENTENCE : REMOVE_DUPLICATE_IDENTICAL_SENTENCE)
    .replaceAll("{changeDir}", changeDir)
    .replaceAll("{change}", change)
    .replaceAll("{archiveDir}", `${layout.archiveDir}/${duplicate.archive}`)
    .replaceAll("{base}", base ?? "the default branch")
    .replaceAll("{paths}", paths);
}

/**
 * Fast-forward has no prompt of its own: the agent's Draft and Implement prompts, each with its additional
 * instructions, joined by a fixed sentence. When all tasks complete and the agent exits cleanly, Spec Control ships automatically.
 */
export function fastForwardPrompt(agent: AgentProfile, change: string): string | undefined {
  if (!fastForwardAvailable(agent)) return undefined;
  const draft = openingPrompt(agent, "draft", change) as string;
  const implement = openingPrompt(agent, "implement", change) as string;
  return `${draft} ${FAST_FORWARD_CONTINUE_SENTENCE} ${implement} ${TASK_COMPLETION_INSTRUCTION}`;
}

/**
 * Every agent can ship: a profile without its own Ship prompt gets the agent-neutral default — suffix and all.
 */
export function shipPrompt(agent: AgentProfile, change: string, { autoMerge = false, convention }: { autoMerge?: boolean; convention?: PrTitleConvention; record?: unknown } = {}): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  const base = `${agent.prompts.ship ?? DEFAULT_SHIP_PROMPT} ${SHIP_COMPLETION_INSTRUCTION}`;
  const titled = convention === "conventional-commits" ? `${base} ${CONVENTIONAL_COMMITS_SHIP_SENTENCE}` : base;
  const prompt = compose(agent, "ship", titled).replaceAll("{change}", change);
  return autoMerge ? `${prompt} ${AUTO_MERGE_DOCS_INSTRUCTION}` : prompt;
}

/**
 * Like Ship: every agent can integrate, configured for it or not — suffix and all. Nothing is substituted into it: the
 * repository folder is the agent's working directory, so no text from the browser reaches its command line.
 */
export function integratePrompt(agent: AgentProfile): string {
  return compose(agent, "integrate", agent.prompts.integrate ?? DEFAULT_INTEGRATE_PROMPT);
}

/**
 * Like Ship: every agent can be asked to resolve conflicts, configured for it or not — suffix and all. With the change's
 * open pull request, a fixed sentence naming it and both its branches follows (resolve-pr-conflicts D3); all three come
 * from the server's list and are validated again here, so nothing that is not a number or a branch name is typed.
 */
export function resolveConflictsPrompt(agent: AgentProfile, change: string, pr?: Pick<PullRequest, "number" | "head" | "base">): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  const prompt = compose(agent, "resolveConflicts", agent.prompts.resolveConflicts ?? DEFAULT_RESOLVE_CONFLICTS_PROMPT).replaceAll("{change}", change);
  if (!pr) return prompt;
  if (!PR_NUMBER(pr.number) || !isBranchName(pr.head) || !isBranchName(pr.base)) throw new Error("invalid pull request");
  return `${prompt} ${resolveConflictsTargetSentence(pr.number, pr.head, pr.base)}`;
}

/** A pull request number as the Merge sentence names it. */
const PR_NUMBER = (pr: unknown): pr is number => typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0;
/** A full commit object name, as `gh` reports `headRefOid`. */
export const HEAD_COMMIT = /^[0-9a-f]{40}$/;

/**
 * Like Ship: every agent can be asked to merge, configured for it or not — suffix and all — and `{change}` stays the
 * only placeholder. The pull request and its head commit follow in a fixed sentence (agent-merges-docs-prs D1); both
 * come from the parsed pull-request list, and anything that is not a positive number or a 40-character object name is
 * refused rather than typed. One line: a profile's prompt may span lines, and a line break would submit it early.
 */
export function mergePrompt(agent: AgentProfile, change: string, { pr, head }: { pr: number; head: string; proposal?: boolean }): string {
  if (!CHANGE_NAME.test(change)) throw new Error("invalid change name");
  if (!PR_NUMBER(pr)) throw new Error("invalid pull request number");
  if (typeof head !== "string" || !HEAD_COMMIT.test(head)) throw new Error("invalid head commit");
  const prompt = compose(agent, "merge", agent.prompts.merge ?? DEFAULT_MERGE_PROMPT).replaceAll("{change}", change);
  return typedForm(`${prompt} ${mergeTargetSentence(pr, head)}`);
}

/**
 * A prompt as the dashboard types it into a terminal: one line, every run of whitespace — line breaks included — one
 * space, nothing leading or trailing. A line break typed would submit the first line early, so nothing the agent could
 * have received is lost. A prompt passed as an argument keeps its line breaks (harden-session-lifecycle D1).
 */
export function typedForm(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface Launch {
  argv: string[];
  /** Set when the command has no `{prompt}` argument: the prompt is typed into the terminal after start-up, as `typedForm`. */
  typed?: string;
}

/** A profile-scoped conversation identifier safe to pass as an argument. */
export const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Whether the profile explicitly supports resuming an exact identified conversation in another worktree. */
export function supportsCrossWorktreeResume(agent: AgentProfile): boolean {
  return Boolean(agent.crossWorktreeResume?.command.some((arg) => arg.includes("{conversationId}")));
}

/** Whether the profile can assign a known conversation identifier on initial start. */
export function assignsConversationId(agent: AgentProfile): boolean {
  return Boolean(
    agent.crossWorktreeResume?.startArgs?.some((arg) => arg.includes("{conversationId}")) ||
      agent.command.some((arg) => arg.includes("{conversationId}")),
  );
}

/**
 * Argument list for the agent. The prompt only ever becomes one whole argument or terminal input — never shell text.
 * Inside a longer argument it is inserted literally: a replacer function's result is not scanned for `$&` and the like.
 */
export function launchCommand(agent: AgentProfile, prompt: string, model?: string, conversationId?: string): Launch {
  let baseCommand = [...agent.command];
  if (conversationId && CONVERSATION_ID.test(conversationId)) {
    const startArgs = agent.crossWorktreeResume?.startArgs?.map((arg) => arg.replaceAll("{conversationId}", () => conversationId));
    if (startArgs && startArgs.length > 0) {
      baseCommand = [baseCommand[0], ...startArgs, ...baseCommand.slice(1)];
    }
    baseCommand = baseCommand.map((arg) => arg.replaceAll("{conversationId}", () => conversationId));
  } else {
    baseCommand = baseCommand.filter((arg) => !arg.includes("{conversationId}"));
  }
  const argv = withLaunchArgs(agent, baseCommand, model);
  if (!baseCommand.some((arg) => arg.includes("{prompt}"))) return { argv, typed: typedForm(prompt) };
  return { argv: argv.map((arg) => arg.replaceAll("{prompt}", () => prompt)) };
}

/**
 * Resumes an identified conversation in a different worktree only when the profile explicitly guarantees exact
 * cross-worktree resume and the source session recorded a verified conversation identifier for that same profile.
 * Plain `resumeCommand` (which continues the latest conversation in the same directory) is never used here.
 */
export function crossWorktreeResumeLaunch(
  agent: AgentProfile,
  source: Pick<ChangeSession, "id" | "agentId" | "conversationId" | "conversationIdProfile">,
  prompt: string,
  model?: string,
): { resumed: true; launch: Launch; conversationId: string } | { resumed: false; reason: string } {
  if (!supportsCrossWorktreeResume(agent)) {
    return {
      resumed: false,
      reason: `${agent.name} cannot safely resume an identified conversation in another worktree; started a new conversation. The previous transcript remains available.`,
    };
  }
  if (source.agentId !== agent.id) {
    return {
      resumed: false,
      reason: `This phase uses ${agent.name} instead of the previous phase's agent; started a new conversation. The previous transcript remains available.`,
    };
  }
  if (!source.conversationId || source.conversationIdProfile !== agent.id || !CONVERSATION_ID.test(source.conversationId)) {
    return {
      resumed: false,
      reason: `No verified conversation identifier was recorded for the previous phase; started a new conversation. The previous transcript remains available.`,
    };
  }
  const crossResume = agent.crossWorktreeResume;
  if (!crossResume) {
    return {
      resumed: false,
      reason: `${agent.name} cannot safely resume an identified conversation in another worktree; started a new conversation. The previous transcript remains available.`,
    };
  }
  const conversationId = source.conversationId;
  const template = crossResume.command.map((arg) => arg.replaceAll("{conversationId}", () => conversationId));
  const argv = withLaunchArgs(agent, template, model);
  const launch: Launch = template.some((arg) => arg.includes("{prompt}"))
    ? { argv: argv.map((arg) => arg.replaceAll("{prompt}", () => prompt)) }
    : { argv, typed: typedForm(prompt) };
  return { resumed: true, launch, conversationId };
}

/**
 * The profile's launch arguments directly after the executable (agent-params D2): before a positional prompt or a
 * subcommand such as `codex resume`, where CLIs still read global options. Every start goes through here.
 */
export function withLaunchArgs(agent: AgentProfile, argv: readonly string[], model?: string): string[] {
  const [executable, ...rest] = argv;
  const args = [executable, ...(agent.launchArgs ?? []), ...rest];
  if (model === undefined) return args;
  if (args.some((arg) => arg.includes("{model}"))) return args.map((arg) => arg.replaceAll("{model}", () => model));
  return [executable, "--model", model, ...args.slice(1)];
}

/** Inserts adapter options after the user's launch options and before the agent command tail. */
export function withPermissionArgs(agent: AgentProfile, argv: readonly string[], permissionArgs: readonly string[]): string[] {
  if (permissionArgs.length === 0) return [...argv];
  const [executable, ...rest] = argv;
  const launchArgCount = agent.launchArgs?.length ?? 0;
  return [executable, ...rest.slice(0, launchArgCount), ...permissionArgs, ...rest.slice(launchArgCount)];
}

/** The resume command with the launch arguments, or undefined when the profile has none. */
export function resumeLaunch(agent: AgentProfile, model?: string): string[] | undefined {
  return agent.resumeCommand && withLaunchArgs(agent, agent.resumeCommand, model);
}

/** The default profile, whatever repository settings say: what Integrate and New project start. */
export function defaultAgentOf(config: Config): AgentProfile | undefined {
  return config.agentSessions.agents.find((a) => a.id === config.agentSessions.defaultAgent);
}

/** The main console's agent: the profile chosen for it, else the default — as a project's agent falls back. */
export function consoleAgentOf(config: Config): AgentProfile | undefined {
  return config.agentSessions.agents.find((a) => a.id === config.agentSessions.consoleAgent) ?? defaultAgentOf(config);
}

/** The console has no opening prompt: every argument that would carry one is left out, and nothing is typed. */
export function launchWithoutPrompt(agent: AgentProfile, model?: string): string[] {
  return withLaunchArgs(agent, agent.command.filter((arg) => !arg.includes("{prompt}")), model);
}

export function agentEnv(agent: AgentProfile, base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !agent.unsetEnv?.includes(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}
