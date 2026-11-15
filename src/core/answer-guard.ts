/**
 * The answer guard (prompt-grounding round, 2026-11 — D1 of
 * handoff/261101-2158-Sun-prompt-enhancement-proposal.md).
 *
 * The prompts tell every role to ground a graded question's committed
 * answer (quiz correctAnswer, practice modelSolution) with a `bash` run in
 * the SAME turn, BEFORE the question call. That run's card would then sit
 * above the open question with the answer one click away. This guard names
 * the coding-tool parts the transcript holds back: every bash/write/edit
 * part that comes earlier in the same message than a graded question still
 * awaiting its answer, or than the practice problem still active.
 *
 * Same-message only, by design: a run from an earlier turn was teaching,
 * already discussed in prose, and hiding it would hide the lesson.
 */

/** Tools whose cards can carry a grading key. */
export const ANSWER_GUARDED_TOOLS: readonly string[] = ["bash", "write", "edit"];

/** Graded question tools: each commits an answer when posed. */
const GRADED_QUESTION_TOOLS: readonly string[] = ["quiz", "probe", "explain", "recall"];

interface GuardPart {
	type: string;
	state?: string;
	toolCallId?: string;
	pluginQuestion?: unknown;
}

function toolName(part: GuardPart): string | null {
	return part.type.startsWith("tool-") ? part.type.slice("tool-".length) : null;
}

/** Is this part a graded question or problem that the learner has not finished? */
function isOpenGate(part: GuardPart, activeProblemId: string | null): boolean {
	const name = toolName(part);
	if (name === null) return false;
	// Active native or plugin-defined practice problem (matched by call id).
	if (activeProblemId !== null && part.toolCallId === activeProblemId) return true;
	// Pending = posed and settled but unanswered (input-available), or still
	// being written. Answered → output-available; a refused call → output-error.
	const openState = part.state === "input-available" || part.state === "input-streaming";
	if (GRADED_QUESTION_TOOLS.includes(name)) return openState;
	if (part.pluginQuestion && (part.pluginQuestion as { status?: string }).status !== "unreadable") {
		return openState;
	}
	return false;
}

/**
 * The indexes (into `parts`) of the coding-tool parts to hold back.
 * `activeProblemId` = the tool call id of the practice problem still active
 * (activeProblemOf), or null.
 */
export function answerGuardedPartIndexes(
	parts: readonly GuardPart[],
	activeProblemId: string | null,
): Set<number> {
	const guarded = new Set<number>();
	const pending: number[] = [];
	parts.forEach((part, index) => {
		const name = toolName(part);
		if (name !== null && ANSWER_GUARDED_TOOLS.includes(name)) {
			pending.push(index);
			return;
		}
		if (isOpenGate(part, activeProblemId)) {
			for (const i of pending) guarded.add(i);
			pending.length = 0;
		}
	});
	return guarded;
}
