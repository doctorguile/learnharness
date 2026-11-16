/** Prompt grounding round (2026-11 — handoff/261101-2158-Sun-prompt-enhancement-proposal.md):
 * the evidence doctrine composes into every role, the teacher's experiment
 * doctrine stays teacher-only, the answer guard holds back grading-key runs,
 * and the lab brief carries the app's own command log. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { composeInstructions } from "../src/agent/teacher-agent.ts";
import { answerGuardedPartIndexes } from "../src/core/answer-guard.ts";
import { labCommandLog } from "../src/agent/subagents/lab.ts";
import { buildCompactionPrompt } from "../src/core/compaction.ts";

describe("evidence doctrine composition", () => {
	it("every role carries the evidence ladder and the 'output decides' rule", () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			const prompt = composeInstructions(kind);
			assert.match(prompt, /## Evidence — how sure is each claim/, kind);
			assert.match(prompt, /\*\*A run\*\* — you executed it and read the output/, kind);
			assert.match(prompt, /suspect the check first/, kind);
		}
	});

	it("the old computation contradiction is gone everywhere", () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			const prompt = composeInstructions(kind);
			assert.ok(!prompt.includes("derivations, computations, reasoning — stays yours"), kind);
			assert.ok(!/Never for internal reasoning or math/.test(prompt), kind);
			assert.match(prompt, /a run can check the result of a derivation or a computation/, kind);
		}
	});

	it("experiments and explanation shapes are teacher-only doctrine", () => {
		const teacher = composeInstructions("teacher");
		assert.match(teacher, /# Experiments — let the machine be the arbiter/);
		assert.match(teacher, /## Explanation shapes/);
		assert.match(teacher, /stop explaining, get his model out first/);
		for (const kind of ["prober", "practice"] as const) {
			const prompt = composeInstructions(kind);
			assert.ok(!prompt.includes("# Experiments"), kind);
			assert.ok(!prompt.includes("## Explanation shapes"), kind);
		}
		// the experiments section sits after the predict/check cycle it builds on
		assert.ok(teacher.indexOf("# The two questions — predict, then check") < teacher.indexOf("# Experiments"));
	});

	it("practice runs its grading key; the prober grounds committed answers", () => {
		assert.match(composeInstructions("practice"), /\*\*Running the grading key\.\*\*/);
		assert.match(composeInstructions("prober"), /to ground the answer you commit/);
	});

	it("the async job discipline is stated once in the teacher prompt", () => {
		const teacher = composeInstructions("teacher");
		assert.equal(teacher.split("A bare dispatch with no surrounding text is a failed turn").length - 1, 1);
		assert.ok(!teacher.includes("### The async discipline"));
	});
});

describe("answer guard", () => {
	const bash = (state = "output-available") => ({ type: "tool-bash", state, toolCallId: "b" });
	it("holds back runs before an open quiz in the same message", () => {
		const parts = [{ type: "text" }, bash(), { type: "tool-write", state: "output-available" }, { type: "tool-quiz", state: "input-available" }];
		assert.deepEqual([...answerGuardedPartIndexes(parts, null)], [1, 2]);
	});
	it("releases them once the quiz is answered", () => {
		const parts = [bash(), { type: "tool-quiz", state: "output-available" }];
		assert.equal(answerGuardedPartIndexes(parts, null).size, 0);
	});
	it("never holds runs that come after the question, or before a refused one", () => {
		assert.equal(answerGuardedPartIndexes([{ type: "tool-explain", state: "input-available" }, bash()], null).size, 0);
		assert.equal(answerGuardedPartIndexes([bash(), { type: "tool-quiz", state: "output-error" }], null).size, 0);
	});
	it("ask_user_question carries no answer key and guards nothing", () => {
		assert.equal(answerGuardedPartIndexes([bash(), { type: "tool-ask_user_question", state: "input-available" }], null).size, 0);
	});
	it("practice: held while the problem is active (native or plugin), released after conclude", () => {
		const parts = [bash(), { type: "tool-problem", state: "input-available", toolCallId: "p1" }];
		assert.deepEqual([...answerGuardedPartIndexes(parts, "p1")], [0]);
		assert.equal(answerGuardedPartIndexes(parts, null).size, 0);
		assert.equal(answerGuardedPartIndexes(parts, "p2").size, 0);
		const pluginProblemParts = [bash(), { type: "tool-coding_problem", state: "input-available", toolCallId: "cp1" }];
		assert.deepEqual([...answerGuardedPartIndexes(pluginProblemParts, "cp1")], [0]);
	});
	it("plugin questions: held while open, released once answered, ignored when unreadable", () => {
		const open = [bash(), { type: "tool-coding_quiz", state: "input-available", pluginQuestion: { status: "posed" } }];
		assert.deepEqual([...answerGuardedPartIndexes(open, null)], [0]);
		const answered = [bash(), { type: "tool-coding_quiz", state: "output-available", pluginQuestion: { status: "posed" } }];
		assert.equal(answerGuardedPartIndexes(answered, null).size, 0);
		const unreadable = [bash(), { type: "tool-coding_quiz", state: "input-available", pluginQuestion: { status: "unreadable" } }];
		assert.equal(answerGuardedPartIndexes(unreadable, null).size, 0);
	});
});

describe("lab command log", () => {
	it("records bash commands with status, and write/edit paths", () => {
		const log = labCommandLog([
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "python3 --version" } }] },
			{ role: "toolResult", toolCallId: "c1", isError: false },
			{ role: "assistant", content: [{ type: "toolCall", id: "c2", name: "write", arguments: { path: "t.py" } }, { type: "toolCall", id: "c3", name: "bash", arguments: { command: "python3 t.py\nexit 1" } }] },
			{ role: "toolResult", toolCallId: "c3", isError: true },
			{ role: "assistant", content: [{ type: "toolCall", id: "c4", name: "read", arguments: { path: "x" } }] },
		]);
		assert.equal(
			log,
			"## Command log (recorded by the app)\n- [ok] `$ python3 --version`\n- [ok] write `t.py`\n- [failed] `$ python3 t.py ⏎ exit 1`",
		);
	});
	it("is null when nothing ran", () => {
		assert.equal(labCommandLog([{ role: "assistant", content: [{ type: "text", text: "hi" }] }]), null);
	});
});

describe("Socratic refinements (J1–J6)", () => {
	it("anti-projection rule composes into every role (J1)", () => {
		for (const kind of ["prober", "teacher", "practice"] as const) {
			assert.match(composeInstructions(kind), /Never attribute to him an insight he did not actually express/, kind);
		}
		for (const kind of ["prober", "teacher"] as const) {
			assert.match(composeInstructions(kind), /never complete a vague or partial answer in your head/, kind);
		}
	});

	it("find-the-flaw, contradiction repair, pressure-testing, cold retrieval, capstone, and steering compose cleanly (J2–J6)", () => {
		const teacher = composeInstructions("teacher");
		const prober = composeInstructions("prober");
		const practice = composeInstructions("practice");
		assert.match(teacher, /find the flaw in a plausible-but-wrong claim/);
		assert.match(practice, /\*\*find the flaw\*\*/);
		assert.match(teacher, /fresh-angle check/);
		assert.match(practice, /what his rule yields on a small concrete case/);
		assert.match(teacher, /one integrative check/);
		assert.match(teacher, /Fold earlier foundations in unannounced/);
		assert.match(teacher, /"just tell me"/);
		for (const p of [teacher, prober]) {
			assert.match(p, /tempting false corollary/);
		}
		// Practice must never carry the teaching cycle's predict vocabulary.
		assert.doesNotMatch(practice, /predict/i);
	});
});

describe("compaction evidence ledger", () => {
	it("sits between the plan tree and the current moment", () => {
		const prompt = buildCompactionPrompt({ spanText: "T", planTreeText: null, kind: "teach" });
		const order = ["## The plan dependency tree", "## Evidence ledger", "## The current moment"].map((s) => prompt.indexOf(s));
		assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1]!)), String(order));
	});
});
