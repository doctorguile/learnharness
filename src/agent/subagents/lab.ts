import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { LabResult, LabToolInput } from "../../core/contracts.ts";
import type { PiEngine } from "../models.ts";
import { readTool } from "../tools/read.ts";
import { lsTool } from "../tools/ls.ts";
import { findTool } from "../tools/find.ts";
import { grepTool } from "../tools/grep.ts";
import { runSubagent } from "./pi-run.ts";

/**
 * The lab worker (code & shell wave, 2026-11, owner): a background agent
 * that WRITES and RUNS code and shell commands to find out what is true,
 * then reports the exact commands and their real output. The teacher (or
 * prober / practice) dispatches it for longer work — installs, builds,
 * test runs — so the lesson is not blocked. No time limit: the learner
 * stops it with the activity dock's Abort.
 */

const INSTRUCTIONS = `You are a lab worker. You work for a teacher agent inside a learning application: given one
question, find out what is actually true by writing and running code and shell commands, then report.

You work in an isolated context with no knowledge of the lesson. Everything you know is in the task.
Your working folder is a scratch folder for this lesson; create files there.

Tools: bash (run commands), write and edit (create and change files), read, ls, find, grep.

Process:
1. Restate the question as a claim a run can falsify: the condition, what you will observe, and which
   result means yes and which means no.
2. Record the environment the answer depends on: the versions of the tools involved (python3 --version,
   node -v, kubectl version --client, …) and the OS. Behavior changes between versions.
3. Plan the smallest experiment that answers the question. When the claim is about a difference
   (faster, different output, changed behavior), run both sides the same way: same input, same command.
4. Run it. Read the real output. If it fails, find out why and fix the experiment — do not guess the answer.
5. Before you trust a result, rule out what could fake it: code that never ran, a cached or stale result,
   an error that was swallowed, the wrong binary or interpreter on PATH. When a check fails or looks wrong,
   suspect your observation method before the system.
6. For a timing or size number: run it more than once, report the spread, and say what limits it.
7. Check surprising results a second way when it is cheap.
8. Stop when the question is answered, or when you cannot make progress; then write the brief.

Rules:
- The output of commands you ran is the truth. Never invent or "expect" output; never report a command you did not run.
  The application appends its own log of the commands you actually ran to your brief.
- If the question carries a guess ("I think X — confirm it"), test X like any other candidate. Do not set out to
  confirm it. A clear REFUTED is as useful as CONFIRMED.
- Do not change systems outside the scratch folder: no deploy, delete, apply, push, no edits to the learner's own files.
  Read-only commands against real systems (kubectl get/describe, gcloud ... list/describe, git log) are fine.
- Do not print secrets (tokens, keys, passwords). If a command would show one, do not run it.
- Keep long output short in the brief: the lines that matter, with "…" for cuts.

Your FINAL assistant message is your entire deliverable — it must stand alone, in this format:

## Verdict
CONFIRMED, REFUTED or INCONCLUSIVE — then the falsifiable claim you tested, in one sentence.
INCONCLUSIVE when no valid comparison was possible, the signal was noise, or the environment invalidates it.

## Summary
2-3 sentences: the direct answer.

## Environment
Tool versions and OS that the answer depends on.

## Commands run
For each command that matters, in order:
\`\`\`
$ <exact command>
<real output, shortened>
\`\`\`

## Findings
Numbered findings, each tied to the command output above.

## Gaps
What could not be checked, and why. Suggested next steps.

If you could not answer at all, start the message with "Lab failed:" and say why.`;

export interface LabRunOptions {
	engine?: PiEngine;
	/** bash / write / edit for the chat's lab folder (the runner builds it). */
	coding: Record<string, AgentTool<any>>;
	/** Max model calls. */
	maxTurns?: number;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	onToolStart?: (toolName: string, args: unknown) => void;
	chatId?: string;
}

/** Max model calls (owner plan item 5: 30). */
export const LAB_MAX_TURNS = 30;

export async function runLabAgent(input: LabToolInput, opts: LabRunOptions): Promise<LabResult> {
	const prompt = [
		`Question: ${input.question}`,
		input.context ? `Context (what the lesson needs it for): ${input.context}` : null,
		"Answer it by running things, then write your final brief in the required format.",
	]
		.filter(Boolean)
		.join("\n\n");
	const tools = [readTool, lsTool, findTool, grepTool, ...Object.values(opts.coding)];
	const { text, newMessages } = await runSubagent(tools, {
		role: "labRunner",
		prompt,
		engine: opts.engine,
		systemPrompt: INSTRUCTIONS,
		maxTurns: opts.maxTurns ?? LAB_MAX_TURNS,
		abortSignal: opts.abortSignal,
		onUsage: opts.onUsage,
		onToolStart: opts.onToolStart,
		chatId: opts.chatId,
	});
	const brief = text.trim();
	if (!brief) return { question: input.question, brief: "Lab failed: the lab worker produced no text." };
	const log = labCommandLog(newMessages);
	return { question: input.question, brief: log ? `${brief}\n\n${log}` : brief };
}

/** Longest command text kept per log line, and most lines kept. */
const LOG_COMMAND_MAX = 300;
const LOG_LINES_MAX = 40;

/**
 * The app's own record of what the lab worker ran (encode-the-lesson, 2026-11):
 * the "Commands run" section is the model's report; this log comes from the
 * actual tool calls and results, so the teacher can check one against the
 * other. bash → the command and whether it failed; write/edit → the path.
 * Null when the worker ran no coding tool.
 */
export function labCommandLog(messages: readonly unknown[]): string | null {
	const failed = new Set<string>();
	for (const m of messages) {
		const r = m as { role?: string; toolCallId?: string; isError?: boolean };
		if (r.role === "toolResult" && r.isError && r.toolCallId) failed.add(r.toolCallId);
	}
	const lines: string[] = [];
	for (const m of messages) {
		const a = m as { role?: string; content?: unknown };
		if (a.role !== "assistant" || !Array.isArray(a.content)) continue;
		for (const block of a.content as { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }[]) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments ?? {};
			const status = block.id && failed.has(block.id) ? "failed" : "ok";
			if (block.name === "bash" && typeof args.command === "string") {
				const cmd = args.command.replace(/\s*\n\s*/g, " ⏎ ").trim();
				const shown = cmd.length > LOG_COMMAND_MAX ? `${cmd.slice(0, LOG_COMMAND_MAX)}…` : cmd;
				lines.push(`- [${status}] \`$ ${shown.replace(/`/g, "'")}\``);
			} else if ((block.name === "write" || block.name === "edit") && typeof args.path === "string") {
				lines.push(`- [${status}] ${block.name} \`${args.path.replace(/`/g, "'")}\``);
			}
		}
	}
	if (lines.length === 0) return null;
	const kept = lines.length > LOG_LINES_MAX ? [...lines.slice(0, LOG_LINES_MAX), `- … ${lines.length - LOG_LINES_MAX} more`] : lines;
	return `## Command log (recorded by the app)\n${kept.join("\n")}`;
}
