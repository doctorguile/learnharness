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
1. Plan the smallest experiment that answers the question.
2. Run it. Read the real output. If it fails, find out why and fix the experiment — do not guess the answer.
3. Check surprising results a second way when it is cheap.
4. Stop when the question is answered, or when you cannot make progress; then write the brief.

Rules:
- The output of commands you ran is the truth. Never invent or "expect" output; never report a command you did not run.
- Do not change systems outside the scratch folder: no deploy, delete, apply, push, no edits to the learner's own files.
  Read-only commands against real systems (kubectl get/describe, gcloud ... list/describe, git log) are fine.
- Do not print secrets (tokens, keys, passwords). If a command would show one, do not run it.
- Keep long output short in the brief: the lines that matter, with "…" for cuts.

Your FINAL assistant message is your entire deliverable — it must stand alone, in this format:

## Summary
2-3 sentences: the direct answer.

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
	const { text } = await runSubagent(tools, {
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
	return { question: input.question, brief: brief || "Lab failed: the lab worker produced no text." };
}
