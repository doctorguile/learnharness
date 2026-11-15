/** Code & shell (2026-11, owner): pi's bash / write / edit for every role
 * and the lab job. Real processes run in a temp dir; models are scripted
 * (faux); stores are in-memory fakes. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, normalizeContext, type FauxResponseStep } from "@earendil-works/pi-ai";
import { createCodingTools, runExtraTool, shellGuard } from "../src/agent/tools/coding.ts";
import { jobTools } from "../src/agent/tools/jobs.ts";
import { createProberTools, createTeacherTools } from "../src/agent/tools.ts";
import { practiceTools } from "../src/agent/tools/practice.ts";
import { toolTimeoutMs } from "../src/agent/tool-execute.ts";
import { createJobRunner, labModelOverride } from "../src/agent/subagents/runner.ts";
import { buildAbortSteer, buildSubagentSteer, isSubagentFailure, type JobRecord, type LabResult, type SteerMessage } from "../src/core/contracts.ts";
import { sanitizeUserSettings } from "../src/core/settings.ts";
import { resolveSettings, shellToolsEnabled } from "../src/core/settings-resolution.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { composeShell } from "../components/settings/agent-section.tsx";
import { labDir, mergePath } from "../src/server/coding.ts";
import { beginTurn, endTurn, isTurnRunning, touchTurn } from "../src/server/turn-liveness.ts";
import type { ChatStore, JobStore } from "../src/core/ports.ts";
import { piEngineForSpec, type PiEngine } from "../src/agent/models.ts";
import { PATHS } from "../config.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "lh-coding-test-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("");
}

describe("shellGuard (a mistake-stopper, not a boundary)", () => {
	const cwd = path.join(TMP, "lab");
	for (const cmd of [
		"kubectl delete pod web-1",
		"kubectl -n prod apply -f deploy.yaml",
		"kubectl edit deploy/web",
		"kubectl patch svc web -p '{}'",
		"kubectl scale deploy web --replicas=0",
		"gcloud compute instances delete vm-1",
		"gcloud run services update web --image x",
		"gcloud sql instances create db1",
		"terraform apply -auto-approve",
		"terraform destroy",
		"git push origin main",
		"cd repo && git push",
		"rm -rf /tmp/other",
		"rm -rf ~/Documents",
		"rm -fr ../sibling",
		"rm -r -f $HOME/x",
		"sudo rm -rf /",
		`echo ok\nkubectl delete ns x`,
	]) {
		it(`blocks: ${cmd.replace(/\n/g, "\\n")}`, () => assert.ok(shellGuard(cmd, cwd), cmd));
	}
	for (const cmd of [
		"kubectl get pods -A",
		"kubectl describe deploy web",
		"kubectl version --client",
		"gcloud --version",
		"gcloud compute instances list",
		"git log --oneline -5",
		"terraform plan",
		"rm -rf build node_modules",
		`rm -rf ${path.join(cwd, "out")}`,
		"rm notes.txt",
		"python3 -c 'print(1)'",
	]) {
		it(`allows: ${cmd}`, () => assert.equal(shellGuard(cmd, cwd), null, cmd));
	}
});

describe("createCodingTools (real processes in a temp dir)", () => {
	const cwd = path.join(TMP, "tools");

	function tools(extra: Partial<Parameters<typeof createCodingTools>[0]> = {}) {
		return createCodingTools({
			cwd,
			prepare: async () => {
				fs.mkdirSync(cwd, { recursive: true });
				return { LH_TEST_MARK: "from-prepare" };
			},
			...extra,
		});
	}

	it("exposes exactly bash / write / edit", () => {
		assert.deepEqual(Object.keys(tools()).sort(), ["bash", "edit", "write"]);
	});

	it("bash runs in the lab folder with the prepared env", async () => {
		const out = await tools().bash!.execute("c1", { command: 'pwd; echo "$LH_TEST_MARK"' }, undefined, () => {});
		const t = text(out);
		assert.ok(t.includes(fs.realpathSync(cwd)) || t.includes(cwd), t);
		assert.match(t, /from-prepare/);
		// The chat card reads details: the output text rides there too.
		assert.match(String((out.details as { text?: string }).text), /from-prepare/);
	});

	it("write then bash: the agent can run the code it wrote", async () => {
		const set = tools();
		await set.write!.execute("w1", { path: "hello.py", content: "print(6 * 7)\n" }, undefined, () => {});
		const out = await set.bash!.execute("b1", { command: "python3 hello.py" }, undefined, () => {});
		assert.match(text(out), /42/);
	});

	it("a blocked command throws the guard message (the loop turns it into an error result)", async () => {
		await assert.rejects(
			tools().bash!.execute("c2", { command: "kubectl delete pod x" }, undefined, () => {}),
			/Blocked by LearnHarness: kubectl delete.*ask them to run it themselves/,
		);
	});

	it("NO time limit: a command outlives toolTimeoutMs (the 30 s guard never wraps these tools)", async () => {
		const prev = toolTimeoutMs.current;
		toolTimeoutMs.current = 100;
		try {
			const out = await tools().bash!.execute("c3", { command: "sleep 0.5; echo survived" }, undefined, () => {});
			assert.match(text(out), /survived/);
		} finally {
			toolTimeoutMs.current = prev;
		}
	});

	it("abort (Esc / dock Abort) kills a running command quickly", async () => {
		const ac = new AbortController();
		const started = Date.now();
		const run = tools().bash!.execute("c4", { command: "sleep 30; echo never" }, ac.signal, () => {});
		setTimeout(() => ac.abort(), 200);
		await assert.rejects(run, /^Error: Operation aborted$/);
		assert.ok(Date.now() - started < 5_000, "killed well before the sleep ends");
	});

	it("keepAlive fires at the start of a command (the turn heartbeat)", async () => {
		let beats = 0;
		await tools({ keepAlive: () => beats++ }).bash!.execute("c5", { command: "true" }, undefined, () => {});
		assert.ok(beats >= 1);
	});
});

describe("registries: every role gets the tools when the setting is on", () => {
	const coding = createCodingTools({ cwd: path.join(TMP, "reg") });
	const jobStore = {} as JobStore;
	const chatStore = { getChat: () => null } as unknown as ChatStore;
	const base = { chatId: "c", chatStore, jobStore, spawn: () => {} };

	it("teacher: bash / write / edit / lab present with coding, absent without", () => {
		const on = createTeacherTools({ ...base, coding } as Parameters<typeof createTeacherTools>[0]);
		for (const name of ["bash", "write", "edit", "lab"]) assert.ok(on[name], name);
		const off = createTeacherTools(base as Parameters<typeof createTeacherTools>[0]);
		for (const name of ["bash", "write", "edit", "lab"]) assert.equal(off[name], undefined, name);
	});

	it("prober: the same", () => {
		const ctx = { ...base, deliver: () => {} } as unknown as Parameters<typeof createProberTools>[0];
		const on = createProberTools({ ...ctx, coding });
		for (const name of ["bash", "write", "edit", "lab", "probe_done"]) assert.ok(on[name], name);
		const off = createProberTools(ctx);
		for (const name of ["bash", "write", "edit", "lab"]) assert.equal(off[name], undefined, name);
	});

	it("practice: the same", () => {
		const ctx = { chatId: "c", chatStore: { getChat: () => null }, jobs: { chatId: "c", jobStore, spawn: () => {} } };
		const on = practiceTools({ ...ctx, coding });
		for (const name of ["bash", "write", "edit", "lab", "problem"]) assert.ok(on[name], name);
		const off = practiceTools(ctx);
		for (const name of ["bash", "write", "edit", "lab"]) assert.equal(off[name], undefined, name);
	});

	it("jobTools registers lab only when asked", () => {
		assert.equal(jobTools({ chatId: "c", jobStore, spawn: () => {} }).lab, undefined);
		assert.ok(jobTools({ chatId: "c", jobStore, spawn: () => {}, lab: true }).lab);
	});
});

describe("settings: agent.shell (ON unless explicitly off)", () => {
	it("absent = on; explicit false = off", () => {
		assert.equal(shellToolsEnabled(resolveSettings(null)), true);
		assert.equal(shellToolsEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { shell: {} } }))), true);
		assert.equal(shellToolsEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { shell: { enabled: false } } }))), false);
	});

	it("read side is lenient (bad shape drops back to on); write side is strict", () => {
		assert.equal(shellToolsEnabled(resolveSettings(sanitizeUserSettings({ version: 1, agent: { shell: { enabled: "no" } } }))), true);
		const ok = parseAgentSettingsBody({ shell: { enabled: false } });
		assert.ok(ok.ok);
		const bad = parseAgentSettingsBody({ shell: { enabled: "no" } });
		assert.equal(bad.ok, false);
	});

	it("composeShell writes the explicit value", () => {
		assert.deepEqual(composeShell(undefined, false), { shell: { enabled: false } });
		assert.deepEqual(composeShell({ graphTools: { enabled: true } }, true), { graphTools: { enabled: true }, shell: { enabled: true } });
	});
});

describe("server helpers", () => {
	it("mergePath: login PATH first, no duplicates, server PATH kept", () => {
		assert.equal(mergePath("/nix/bin:/usr/bin", "/usr/bin:/bin"), "/nix/bin:/usr/bin:/bin");
		assert.equal(mergePath(null, "/usr/bin:/bin"), "/usr/bin:/bin");
	});

	it("labDir never leaves data/labs", () => {
		for (const id of ["../../etc", "..", ".", "", "a/b", "chat_mv27rrra_feff23b6"]) {
			assert.equal(path.dirname(labDir(id)), PATHS.labs, id);
		}
		assert.equal(path.basename(labDir("chat_mv27rrra_feff23b6")), "chat_mv27rrra_feff23b6");
	});

	it("touchTurn keeps a long turn alive and ignores chats with no turn", () => {
		const chatId = `touch-${Date.now()}`;
		touchTurn(chatId);
		assert.equal(isTurnRunning(chatId), false, "no turn → no entry created");
		assert.ok(beginTurn(chatId));
		touchTurn(chatId);
		assert.equal(isTurnRunning(chatId), true);
		endTurn(chatId);
	});

	it("runExtraTool: unknown name → null; a throw → an error tool result", async () => {
		assert.equal(await runExtraTool(undefined, { id: "1", name: "bash", arguments: {} }, undefined), null);
		const set = createCodingTools({ cwd: path.join(TMP, "extra") });
		const blocked = await runExtraTool(set, { id: "2", name: "bash", arguments: { command: "git push" } }, undefined);
		assert.equal(blocked?.isError, true);
		assert.match(text(blocked!), /^ERROR: Blocked by LearnHarness/);
	});
});

describe("lab job contract + runner", () => {
	const job = { id: "job_lab1", kind: "lab" as const, toolCallId: "call-lab1" };

	it("steer text tells the teacher to teach from the output; failure + abort shapes", () => {
		const ok: LabResult = { question: "q", brief: "## Summary\nIt prints 42." };
		assert.equal(isSubagentFailure("lab", ok), false);
		assert.match(buildSubagentSteer(job, ok).content, /^Lab run complete.*Teach from that output/s);
		assert.equal(isSubagentFailure("lab", { question: "q", brief: "Lab failed: no shell" }), true);
		assert.match(buildAbortSteer(job).content, /lab job was aborted/);
	});

	function memStores(chatId: string) {
		const jobs = new Map<string, JobRecord>();
		const jobStore = {
			getJob: (id: string) => jobs.get(id) ?? null,
			updateJob: (id: string, patch: Partial<JobRecord>) => {
				const j = jobs.get(id);
				if (j) jobs.set(id, { ...j, ...patch });
			},
		} as unknown as JobStore;
		jobs.set(job.id, {
			...job,
			chatId,
			status: "running",
			activity: "",
			createdAt: "",
			updatedAt: "",
			input: { question: "What does python print for 6*7?" },
		});
		const chatStore = { getChat: () => ({ id: chatId, messages: [] }) } as unknown as ChatStore;
		return { jobs, jobStore, chatStore };
	}

	function faux(steps: FauxResponseStep[]): PiEngine {
		const core = createFauxCore({ tokenSize: { min: 64, max: 64 } });
		core.setResponses(steps);
		return { model: core.getModel(), streamFn: core.streamSimple };
	}

	it("runs bash for real and delivers the brief", async () => {
		const { jobs, jobStore, chatStore } = memStores("chat-lab-ok");
		const steers: SteerMessage[] = [];
		const cwd = path.join(TMP, "lab-run");
		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async (s) => void steers.push(s),
			codingToolsFor: () =>
				createCodingTools({ cwd, prepare: async () => (fs.mkdirSync(cwd, { recursive: true }), {}) }),
		});
		let seenOutput = "";
		labModelOverride.current = faux([
			fauxAssistantMessage([fauxToolCall("bash", { command: "python3 -c 'print(6*7)'" }, { id: "b1" })], { stopReason: "toolUse" }),
			(context) => {
				const result = context.messages.find((m) => m.role === "toolResult" && m.toolCallId === "b1");
				seenOutput = result && result.role === "toolResult" ? text(result as never) : "";
				return fauxAssistantMessage([fauxText(`## Summary\nPython prints ${seenOutput.trim()}.`)]);
			},
		]);
		try {
			await runner.runJob(job.id);
		} finally {
			labModelOverride.current = undefined;
		}
		assert.match(seenOutput, /42/, "the model saw the REAL output");
		assert.equal(jobs.get(job.id)?.status, "done");
		assert.match(steers[0]!.content, /Python prints 42/);
		// the app's own command log rides after the model's brief (D5)
		assert.match(steers[0]!.content, /## Command log \(recorded by the app\)\n- \[ok\] `\$ python3 -c 'print\(6\*7\)'`/);
	});

	it("setting turned off between dispatch and spawn → an honest 'Lab failed'", async () => {
		const { jobs, jobStore, chatStore } = memStores("chat-lab-off");
		const steers: SteerMessage[] = [];
		const runner = createJobRunner({ chatStore, jobStore, deliver: async (s) => void steers.push(s), codingToolsFor: () => undefined });
		labModelOverride.current = faux([fauxAssistantMessage([fauxText("unused")])]);
		try {
			await runner.runJob(job.id);
		} finally {
			labModelOverride.current = undefined;
		}
		assert.equal(jobs.get(job.id)?.status, "error");
		assert.match(steers[0]!.content, /Lab failed: code & shell is turned off/);
	});
});

describe("abort after a tool call ends as an abort, not an error", () => {
	it("an already-aborted signal never reaches the provider: stopReason aborted, zero usage", async () => {
		const engine = piEngineForSpec({ provider: "openai", id: "gpt-4o-mini", thinkingLevel: "off" });
		const ac = new AbortController();
		ac.abort();
		const stream = engine.streamFn(engine.model, normalizeContext({ messages: [] }), { signal: ac.signal });
		const events: Array<{ type: string; reason?: string; error?: { stopReason?: string; usage?: { totalTokens: number } } }> = [];
		for await (const ev of stream as AsyncIterable<(typeof events)[number]>) events.push(ev);
		assert.equal(events.length, 1);
		assert.equal(events[0]!.type, "error");
		assert.equal(events[0]!.reason, "aborted");
		assert.equal(events[0]!.error?.stopReason, "aborted");
		assert.equal(events[0]!.error?.usage?.totalTokens, 0);
	});
});
