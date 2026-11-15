import * as path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";

/**
 * Code & shell tools (2026-11, owner): pi's own `bash`, `write` and `edit`
 * (@earendil-works/pi-coding-agent) for every role — prober, teacher,
 * practice and the background workers — so teaching can rest on output the
 * agent actually ran, not on memory ("POC / run CLI / testing give it a
 * grounded truth for teaching").
 *
 * Owner decisions baked here:
 *  - NO time limit. These tools never go through serverExecute's 30 s
 *    guard. The learner stops a command with Esc (aborts the turn) or the
 *    activity dock's Abort (jobs); the abort signal reaches pi's bash, which
 *    kills the command's process tree.
 *  - ON by default (agent.shell.enabled — the composition root decides).
 *  - The working folder is per chat (data/labs/<chatId>/). It is the
 *    default place, NOT a sandbox: commands can reach any path the app's
 *    user can.
 *  - A guard refuses a short list of commands that change systems outside
 *    the lab folder (shellGuard). It stops mistakes; it is NOT a security
 *    boundary (`cd / && rm -rf x`, scripts, aliases all get past it).
 *
 * The app keeps its OWN read / ls / find / grep (image support, output
 * caps); pi's versions of those are not added (same names).
 */

export interface CodingToolsConfig {
	/** The working folder (created on first use by `prepare`). */
	cwd: string;
	/** Runs before each call: create the folder, resolve the login-shell
	 *  PATH. Returns environment overrides for bash (e.g. { PATH }). */
	prepare?: () => Promise<Record<string, string>>;
	/** Called at start and every minute while a command runs — the turn
	 *  liveness heartbeat (a long command must not look like a dead turn). */
	keepAlive?: () => void;
}

const KEEP_ALIVE_MS = 60_000;

/** The guard's list (owner-approved, 2026-11): commands that change
 *  systems outside the lab folder. Matched per shell segment. */
const BLOCKED: ReadonlyArray<{ pattern: RegExp; what: string }> = [
	{ pattern: /\bkubectl\b.*\s(delete|apply|edit|patch|scale)\b/, what: "kubectl delete/apply/edit/patch/scale changes a cluster" },
	{ pattern: /\bgcloud\b.*\s(delete|create|update)\b/, what: "gcloud delete/create/update changes cloud resources" },
	{ pattern: /\bterraform\s+(apply|destroy)\b/, what: "terraform apply/destroy changes infrastructure" },
	{ pattern: /\bgit\b.*\spush\b/, what: "git push changes a remote repository" },
];

/** `rm` with both -r and -f (any flag order or spelling). */
const RM_RF = /^rm\s+((?:-[a-zA-Z]*\s+|--[a-z-]+\s+)*)(.*)$/;

/** Split a command line into simple segments (; && || | and newlines).
 *  Quotes are not parsed — the guard is a mistake-stopper, not a parser. */
function segments(command: string): string[] {
	return command
		.split(/\n|;|&&|\|\||\|/)
		.map((s) => s.trim().replace(/^(sudo|exec|command|time|nohup)\s+/, ""))
		.filter(Boolean);
}

/** True when an rm target is outside `cwd`: absolute paths elsewhere, home
 *  (~), variables ($X), or any `..`. Relative names stay inside. */
function rmTargetOutside(target: string, cwd: string): boolean {
	const t = target.replace(/^['"]|['"]$/g, "");
	if (!t || t.startsWith("-")) return false;
	if (t.startsWith("~") || t.includes("$") || t.split("/").includes("..")) return true;
	if (path.isAbsolute(t)) {
		const rel = path.relative(cwd, t);
		return rel === "" || rel.startsWith("..") || path.isAbsolute(rel);
	}
	return false;
}

/** The reason a command is refused, or null to run it. Pure; exported
 *  for tests. */
export function shellGuard(command: string, cwd: string): string | null {
	for (const segment of segments(command)) {
		for (const { pattern, what } of BLOCKED) {
			if (pattern.test(segment)) return what;
		}
		const rm = segment.match(RM_RF);
		if (rm) {
			const flags = (rm[1] ?? "").replace(/\s+/g, "");
			const recursive = /-[a-zA-Z]*[rR]/.test(flags) || flags.includes("--recursive");
			const force = /-[a-zA-Z]*f/.test(flags) || flags.includes("--force");
			if (recursive && force && (rm[2] ?? "").split(/\s+/).some((t) => rmTargetOutside(t, cwd))) {
				return "rm -rf outside the lab folder deletes files you may need";
			}
		}
	}
	return null;
}

function blockedMessage(what: string): string {
	return (
		`Blocked by LearnHarness: ${what}. ` +
		"Do not try another way to run it. Show the learner the exact command, explain what it would change, " +
		"and ask them to run it themselves if they want that change."
	);
}

/** The chat's tool card (and the record) read a tool result's `details`;
 *  pi's tools put their output in `content` and leave `details` empty
 *  (bash) or diff-only (edit). Copy the output text into `details.text`,
 *  keeping pi's own fields — ToolCallCard renders `{ text }` verbatim. */
function withTextDetails<T extends { content: Array<{ type: string; text?: string }>; details?: unknown }>(result: T): T {
	const text = result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n");
	const details = result.details && typeof result.details === "object" ? result.details : {};
	return { ...result, details: { ...details, text } };
}

/** bash / write / edit for one working folder. */
export function createCodingTools(cfg: CodingToolsConfig): Record<string, AgentTool<any>> {
	// The env overrides resolved by the latest prepare(); spawnHook is
	// synchronous, so execute resolves them first and the hook reads them.
	let envOverrides: Record<string, string> = {};
	const prepare = async () => {
		if (cfg.prepare) envOverrides = await cfg.prepare();
	};

	const bash = createBashTool(cfg.cwd, {
		exposeSessionEnvironment: false,
		spawnHook: (ctx) => ({ ...ctx, env: { ...ctx.env, ...envOverrides } }),
	});
	const write = createWriteTool(cfg.cwd);
	const edit = createEditTool(cfg.cwd);

	const guardedBash: AgentTool<any> = {
		...bash,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const command = typeof (params as { command?: unknown })?.command === "string" ? (params as { command: string }).command : "";
			const blocked = shellGuard(command, cfg.cwd);
			if (blocked) throw new Error(blockedMessage(blocked));
			await prepare();
			cfg.keepAlive?.();
			const beat = cfg.keepAlive ? setInterval(cfg.keepAlive, KEEP_ALIVE_MS) : undefined;
			try {
				return withTextDetails(await bash.execute(toolCallId, params as { command: string; timeout?: number }, signal, onUpdate));
			} catch (err) {
				// The app's abort wording (tool-execute.ts): the chat keys on the
				// exact text "Operation aborted" to show an abort as terminal, not
				// as a tool error the agent will retry. pi's bash says "Command
				// aborted" (after any partial output).
				if (signal?.aborted) throw new Error("Operation aborted");
				throw err;
			} finally {
				if (beat) clearInterval(beat);
			}
		},
	};
	const withPrepare = (tool: AgentTool<any>): AgentTool<any> => ({
		...tool,
		execute: async (toolCallId, params, signal, onUpdate) => {
			await prepare();
			return withTextDetails(await tool.execute(toolCallId, params, signal, onUpdate));
		},
	});

	return { bash: guardedBash, write: withPrepare(write), edit: withPrepare(edit) };
}

/** The worker prompt add-on: one paragraph appended to a background
 *  worker's instructions when it has the tools. */
export const WORKER_CODING_NOTE =
	"You can also run commands (`bash`) and write files (`write`, `edit`) in a scratch folder. " +
	"When running something is more reliable than reading or remembering (how code behaves, what a CLI prints, " +
	"a library's API, a number), run it and report the exact command and its real output. " +
	"For a package or API fact, the installed package, its own --help, or `npm view` / `pip show` output outranks a blog post. " +
	"Do not change systems outside the scratch folder (deploy, delete, apply, push). Do not print secrets.";

/** Visual maker + shell (2026-11): coordinates come from a script, not mental arithmetic. */
export const VISUAL_CODING_TIP =
	"When the figure needs more than a few computed coordinates (plotted points, angles, projections), compute them " +
	"with a short script and paste the numbers into the SVG. Do not do the arithmetic in your head.";

/** Demo builder + shell (2026-11): formulas and constants are checked before they are encoded. */
export const DEMO_CODING_TIP =
	"Before you encode a formula or a constant in the demo, check it numerically with a short script (a known value, " +
	"a limiting case). A demo that runs but computes the wrong thing is worse than no demo.";

/** Run one extra tool inside a worker's OWN loop (visual maker, PDF reader:
 *  they call the model directly and execute tools by name). Returns null
 *  when the name is not one of `tools`. Never throws: a failure becomes an
 *  error tool result the model can read. */
export async function runExtraTool(
	tools: Record<string, AgentTool<any>> | undefined,
	call: { id: string; name: string; arguments: unknown },
	signal: AbortSignal | undefined,
): Promise<ToolResultMessage | null> {
	const tool = tools?.[call.name];
	if (!tool) return null;
	try {
		const args = tool.prepareArguments ? tool.prepareArguments(call.arguments) : call.arguments;
		const result = await tool.execute(call.id, args, signal, () => {});
		return {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: result.content,
			isError: false,
			timestamp: Date.now(),
		};
	} catch (err) {
		return {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: `ERROR: ${err instanceof Error ? err.message : String(err)}` }],
			isError: true,
			timestamp: Date.now(),
		};
	}
}
