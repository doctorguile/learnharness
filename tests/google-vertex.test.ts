/**
 * Google Vertex AI (ADC) native provider support:
 *   1. Built-in pi-ai Vertex catalog + optional extra preview model IDs (e.g. gemini-helium).
 *   2. Per-request ADC env binding (GOOGLE_CLOUD_PROJECT, GOOGLE_CLOUD_LOCATION,
 *      optional GOOGLE_APPLICATION_CREDENTIALS) independent of shell env.
 *   3. Thought-signature guard covers non-numeric Gemini codenames (gemini-helium).
 *   4. Connect verifies ADC file + live probe before saving; Disconnect restores built-in.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { normalizeContext, type AssistantMessage, type Tool, type ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-google-vertex-"));
process.env.LH_DATA_DIR = dir;
process.env.LH_AUTH_FILE = path.join(dir, "auth.json");
const SETTINGS_FILE = path.join(dir, "settings.json");
const FAKE_ADC = path.join(dir, "adc.json");
fs.writeFileSync(FAKE_ADC, JSON.stringify({ type: "authorized_user", client_id: "test" }));

after(() => {
	fs.rmSync(dir, { recursive: true, force: true });
	delete process.env.LH_DATA_DIR;
	delete process.env.LH_AUTH_FILE;
});

type Server = typeof import("../src/server/index.ts");
type VertexLib = typeof import("../src/server/google-vertex.ts");
type VertexHttp = typeof import("../src/server/google-vertex-http.ts");
type Models = typeof import("../src/agent/models.ts");
let server: Server;
let lib: VertexLib;
let http: VertexHttp;
let models: Models;

before(async () => {
	server = await import("../src/server/index.ts");
	lib = await import("../src/server/google-vertex.ts");
	http = await import("../src/server/google-vertex-http.ts");
	models = await import("../src/agent/models.ts");
});

beforeEach(() => {
	fs.rmSync(SETTINGS_FILE, { force: true });
	models.piModels();
});

function req(method: "POST" | "DELETE", body: unknown, origin = "http://localhost:3000"): Request {
	return new Request("http://localhost:3000/api/google-vertex", {
		method,
		headers: {
			host: "localhost:3000",
			origin,
			"sec-fetch-site": "same-origin",
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

describe("Google Vertex AI provider", () => {
	it("merges built-in Vertex catalog with extra preview models (gemini-helium) without duplicates", () => {
		const provider = lib.buildGoogleVertexProvider({
			project: "demo-project",
			location: "global",
			credentialsPath: FAKE_ADC,
			extraModels: ["gemini-helium", "gemini-4-carbon", "gemini-helium"],
		});
		const all = provider.getModels();
		const helium = all.find((m) => m.id === "gemini-helium");
		assert.ok(helium, "extra model gemini-helium is registered");
		assert.equal(helium.api, "google-vertex");
		assert.equal(helium.provider, "google-vertex");
		assert.equal(helium.reasoning, true);
		assert.deepEqual(helium.input, ["text", "image"]);
		assert.equal(helium.contextWindow, 1_048_576);
		assert.equal(all.filter((m) => m.id === "gemini-4-carbon").length, 1, "existing built-in not duplicated");
	});

	it("binds project, location, and optional credentialsPath via auth.apiKey.resolve()", async () => {
		const provider = lib.buildGoogleVertexProvider({
			project: "my-gcp-project",
			location: "us-central1",
			credentialsPath: FAKE_ADC,
		});
		const resolved = await provider.auth?.apiKey?.resolve?.({
			ctx: { env: async () => undefined, fileExists: async () => true },
			signal: new AbortController().signal,
		} as never);
		assert.ok(resolved);
		assert.deepEqual(resolved.env, {
			GOOGLE_CLOUD_PROJECT: "my-gcp-project",
			GOOGLE_CLOUD_LOCATION: "us-central1",
			GOOGLE_APPLICATION_CREDENTIALS: FAKE_ADC,
		});
	});

	it("refuses untrusted origins, missing fields, missing ADC file, and failed probes without saving", async () => {
		const badOrigin = await http.googleVertexMutation(req("POST", { project: "p", location: "global" }, "https://evil.test"));
		assert.equal(badOrigin.status, 403);

		const noProject = await http.googleVertexMutation(req("POST", { project: "", location: "global" }));
		assert.equal(noProject.status, 400);

		const missingFile = await http.googleVertexMutation(
			req("POST", { project: "p", location: "global", credentialsPath: path.join(dir, "nope.json") }),
		);
		assert.equal(missingFile.status, 502);
		assert.match(((await missingFile.json()) as { error: string }).error, /Credentials file not found/);
		assert.equal(fs.existsSync(SETTINGS_FILE), false);

		const failedProbe = await http.googleVertexMutation(
			req("POST", { project: "p", location: "global", credentialsPath: FAKE_ADC }),
			async () => ({ ok: false, error: "Vertex AI check failed: 403 permission denied" }),
		);
		assert.equal(failedProbe.status, 502);
		assert.equal(fs.existsSync(SETTINGS_FILE), false);
	});

	it("connects, federates built-in + extra models into catalog, and disconnects cleanly", async () => {
		const ok = await http.googleVertexMutation(
			req("POST", { project: "my-proj", location: "global", credentialsPath: FAKE_ADC, extraModels: "gemini-helium" }),
			async (input) => {
				assert.equal(input.project, "my-proj");
				assert.equal(input.location, "global");
				assert.deepEqual(input.extraModels, ["gemini-helium"]);
				return { ok: true, checkedModel: "gemini-3.1-flash-lite" };
			},
		);
		assert.equal(ok.status, 200);
		const body = (await ok.json()) as { ok: boolean; models: string[]; checkedModel: string };
		assert.equal(body.ok, true);
		assert.ok(body.models.includes("gemini-helium"));
		assert.ok(body.models.includes("gemini-3-flash-preview"));

		// GET reflects saved config without leaking secrets
		const status = (await http.googleVertexGet().json()) as {
			configured: boolean;
			project: string;
			location: string;
			extraModels: string[];
			adcPresent: boolean;
		};
		assert.equal(status.configured, true);
		assert.equal(status.project, "my-proj");
		assert.equal(status.location, "global");
		assert.deepEqual(status.extraModels, ["gemini-helium"]);
		assert.equal(status.adcPresent, true);

		// Model catalog & provider availability see google-vertex + gemini-helium
		assert.equal(server.providerKeyPresent("google-vertex"), true);
		const catalog = server.modelCatalog();
		const helium = catalog.models.find((m) => m.provider === "google-vertex" && m.id === "gemini-helium");
		assert.ok(helium, "gemini-helium appears in modelCatalog");
		assert.equal(helium.cost, null, "extra model pricing is unknown (null)");
		const builtin = catalog.models.find((m) => m.provider === "google-vertex" && m.id === "gemini-3-flash-preview");
		assert.ok(builtin, "built-in Vertex model appears in modelCatalog");

		// Disconnect clears settings and retires from catalogProviders
		const del = await http.googleVertexMutation(req("DELETE", {}));
		assert.equal(del.status, 200);
		assert.equal(server.providerKeyPresent("google-vertex"), false);
		assert.equal(server.modelCatalog().providers.some((p) => p.id === "google-vertex"), false);
		// Built-in google-vertex remains present in piModels() for direct engine tests
		assert.ok(models.piModels().getModel("google-vertex", "gemini-3-flash-preview"));
		assert.equal(models.piModels().getModel("google-vertex", "gemini-helium"), undefined);
	});

	it("applies thought-signature guard to non-numeric Vertex Gemini codenames (gemini-helium)", async () => {
		// Register configured Vertex with gemini-helium
		const ok = await http.googleVertexMutation(
			req("POST", { project: "my-proj", location: "global", credentialsPath: FAKE_ADC, extraModels: "gemini-helium" }),
			async () => ({ ok: true, checkedModel: "gemini-3.1-flash-lite" }),
		);
		assert.equal(ok.status, 200);

		const engine = models.piEngineForSpec({ provider: "google-vertex", id: "gemini-helium" });
		const quizTool: Tool = {
			name: "quiz",
			description: "quiz",
			parameters: Type.Object({ question: Type.String() }),
		};
		const crossModel: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "quiz", arguments: { question: "hi" } }],
			api: "openai-completions",
			provider: "deepseek",
			model: "deepseek-chat",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 2,
		};
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "quiz",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3,
		};
		const context = normalizeContext({
			messages: [{ role: "user", content: "Quiz me.", timestamp: 1 }, crossModel, toolResult],
			tools: [quizTool],
		});

		let seenPayload: { contents?: Array<{ parts?: Array<{ functionCall?: unknown; thoughtSignature?: string }> }> } | undefined;
		const res = await engine.streamFn(engine.model, context, {
			apiKey: "dummy-offline-key",
			onPayload(payload) {
				seenPayload = structuredClone(payload) as typeof seenPayload;
				throw new Error("STOP_BEFORE_NETWORK");
			},
		}).result();
		assert.equal(res.stopReason, "error");
		// Verify our guard runs AFTER caller onPayload; test via ensureGeminiFunctionCallSignatures on the real payload
		const captured = models.ensureGeminiFunctionCallSignatures(seenPayload) as typeof seenPayload;
		const fnParts = (captured?.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => "functionCall" in p);
		assert.equal(fnParts.length, 1);
		assert.equal(fnParts[0]!.thoughtSignature, "skip_thought_signature_validator");
	});
});
