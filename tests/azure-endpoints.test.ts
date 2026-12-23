/**
 * Multi-endpoint Azure OpenAI / Foundry provider support:
 *   1. URL normalization (openai.azure.com & services.ai.azure.com → /openai/v1)
 *      and deterministic id/envVar derivation.
 *   2. GET /models discovery + catalog intersection + manual deployment ID merge,
 *      with fallback to manual IDs if /models is restricted.
 *   3. Live Responses API probe (maxTokens: 16) gates save; failed probe saves nothing.
 *   4. Multiple regional Azure endpoints stay isolated (separate baseUrl, key, models)
 *      and their AZURE_OPENAI_KEY_* vars never appear in unknownRows.
 *   5. Disconnect removes only that endpoint and its saved key.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import {
	azureEndpointEnvVar,
	azureEndpointIdFromName,
	isAzureEndpointEnvVar,
	isAzureEndpointId,
	normalizeAzureEndpointUrl,
} from "../src/core/index.ts";
import { classifyKeys } from "../components/settings/keys-section.tsx";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-azure-endpoints-"));
process.env.LH_DATA_DIR = dir;
process.env.LH_AUTH_FILE = path.join(dir, "auth.json");
const SETTINGS_FILE = path.join(dir, "settings.json");
const AUTH_FILE = path.join(dir, "auth.json");

after(() => {
	fs.rmSync(dir, { recursive: true, force: true });
	delete process.env.LH_DATA_DIR;
	delete process.env.LH_AUTH_FILE;
	for (const k of Object.keys(process.env)) {
		if (isAzureEndpointEnvVar(k)) delete process.env[k];
	}
});

type Server = typeof import("../src/server/index.ts");
type AzureLib = typeof import("../src/server/azure-endpoints.ts");
type AzureHttp = typeof import("../src/server/azure-endpoints-http.ts");
type Models = typeof import("../src/agent/models.ts");
let server: Server;
let lib: AzureLib;
let http: AzureHttp;
let models: Models;

before(async () => {
	server = await import("../src/server/index.ts");
	lib = await import("../src/server/azure-endpoints.ts");
	http = await import("../src/server/azure-endpoints-http.ts");
	models = await import("../src/agent/models.ts");
});

beforeEach(() => {
	fs.rmSync(SETTINGS_FILE, { force: true });
	fs.rmSync(AUTH_FILE, { force: true });
	for (const k of Object.keys(process.env)) {
		if (isAzureEndpointEnvVar(k)) delete process.env[k];
	}
	models.piModels();
});

function req(method: "POST" | "DELETE", body: unknown, origin = "http://localhost:3000"): Request {
	return new Request("http://localhost:3000/api/azure-endpoints", {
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

describe("Azure OpenAI multi-endpoint helpers", () => {
	it("normalizes Azure OpenAI and Foundry URLs to /openai/v1", () => {
		assert.equal(
			normalizeAzureEndpointUrl("https://ai-east-us-2.openai.azure.com"),
			"https://ai-east-us-2.openai.azure.com/openai/v1",
		);
		assert.equal(
			normalizeAzureEndpointUrl("https://aks-aoai-westus.services.ai.azure.com/openai/"),
			"https://aks-aoai-westus.services.ai.azure.com/openai/v1",
		);
		assert.equal(
			normalizeAzureEndpointUrl("https://ai-east-us-2.openai.azure.com/openai/v1/responses"),
			"https://ai-east-us-2.openai.azure.com/openai/v1",
		);
		assert.equal(normalizeAzureEndpointUrl("https://user:pass@ai-east-us-2.openai.azure.com"), "");
	});

	it("derives stable azure-<slug> ids and AZURE_OPENAI_KEY_<SLUG> env vars", () => {
		const id = azureEndpointIdFromName("Azure OpenAI East US 2");
		assert.equal(id, "azure-openai-east-us-2");
		assert.equal(isAzureEndpointId(id), true);
		const envVar = azureEndpointEnvVar(id);
		assert.equal(envVar, "AZURE_OPENAI_KEY_OPENAI_EAST_US_2");
		assert.equal(isAzureEndpointEnvVar(envVar), true);
		assert.equal(isAzureEndpointId("azure"), false);
		assert.equal(isAzureEndpointId("openai"), false);
	});

	it("intersects /models with built-in Azure catalog and merges manual deployments", () => {
		const catalog = lib.azureBuiltinCatalog();
		const merged = lib.resolveAzureConnectModels(
			catalog,
			["gpt-5.4", "not-a-chat-model-xyz"],
			["gpt-6.1-sol", "my-custom-deployment"],
		);
		assert.deepEqual(merged, ["gpt-5.4", "gpt-6.1-sol", "my-custom-deployment"]);
		assert.ok(["gpt-5.4", "gpt-6.1-sol"].includes(lib.pickAzureProbeModel(catalog, merged)!));
	});
});

describe("Azure OpenAI multi-endpoint HTTP & isolation", () => {
	it("connects multiple regional endpoints independently and isolates their baseUrl & keys", async () => {
		const keyEast = "az-east-us-2-secret-key-1234";
		const keyWest = "az-west-us-secret-key-5678";

		const r1 = await http.azureEndpointsMutation(
			req("POST", {
				name: "East US 2",
				baseUrl: "https://ai-east-us-2.openai.azure.com",
				key: keyEast,
				manualModels: "gpt-6.1-sol",
			}),
			{
				discover: async (baseUrl, apiKey) => {
					assert.equal(baseUrl, "https://ai-east-us-2.openai.azure.com/openai/v1");
					assert.equal(apiKey, keyEast);
					return { ok: true, ids: ["gpt-5.4", "text-embedding-3-large"] };
				},
				check: async (input) => {
					assert.ok(["gpt-5.4", "gpt-6.1-sol"].includes(input.modelId));
					return { ok: true, checkedModel: input.modelId };
				},
			},
		);
		assert.equal(r1.status, 200);
		const b1 = (await r1.json()) as { ok: boolean; id: string; models: string[] };
		assert.equal(b1.id, "azure-east-us-2");
		assert.deepEqual(b1.models, ["gpt-5.4", "gpt-6.1-sol"]);

		// Second regional endpoint where /models is restricted (403) — falls back to manualModels
		const r2 = await http.azureEndpointsMutation(
			req("POST", {
				name: "Foundry West US",
				baseUrl: "https://aks-aoai-westus.services.ai.azure.com/openai/v1",
				key: keyWest,
				manualModels: "gpt-5.6-sol, custom-foundry-deploy",
			}),
			{
				discover: async () => ({ ok: false, error: "Endpoint returned HTTP 403 for /models", status: 403 }),
				check: async (input) => {
					assert.equal(input.baseUrl, "https://aks-aoai-westus.services.ai.azure.com/openai/v1");
					assert.equal(input.apiKey, keyWest);
					return { ok: true, checkedModel: input.modelId };
				},
			},
		);
		assert.equal(r2.status, 200);
		const b2 = (await r2.json()) as { ok: boolean; id: string; models: string[]; discoveryWarning?: string };
		assert.equal(b2.id, "azure-foundry-west-us");
		assert.deepEqual(b2.models, ["custom-foundry-deploy", "gpt-5.6-sol"]);
		assert.match(b2.discoveryWarning ?? "", /403/);

		// Duplicate name on new endpoint returns 409
		const dup = await http.azureEndpointsMutation(
			req("POST", { name: "East US 2", baseUrl: "https://other.openai.azure.com", key: keyEast, manualModels: "gpt-5.4" }),
			{ discover: async () => ({ ok: true, ids: [] }), check: async () => ({ ok: true, checkedModel: "gpt-5.4" }) },
		);
		assert.equal(dup.status, 409);

		// Both providers are registered and isolated in piModels()
		const p1 = models.piModels().getProvider("azure-east-us-2");
		const p2 = models.piModels().getProvider("azure-foundry-west-us");
		assert.ok(p1 && p2);
		const a1 = await p1.auth?.apiKey?.resolve?.({} as never);
		const a2 = await p2.auth?.apiKey?.resolve?.({} as never);
		assert.equal(a1?.auth.apiKey, keyEast);
		assert.equal(a1?.env?.AZURE_OPENAI_BASE_URL, "https://ai-east-us-2.openai.azure.com/openai/v1");
		assert.equal(a2?.auth.apiKey, keyWest);
		assert.equal(a2?.env?.AZURE_OPENAI_BASE_URL, "https://aks-aoai-westus.services.ai.azure.com/openai/v1");

		// Model catalog exposes both; catalog-matched keeps pricing, unlisted deployment has null cost
		const cat = server.modelCatalog();
		assert.ok(cat.models.find((m) => m.provider === "azure-east-us-2" && m.id === "gpt-5.4"));
		const customDeploy = cat.models.find((m) => m.provider === "azure-foundry-west-us" && m.id === "custom-foundry-deploy");
		assert.ok(customDeploy);
		assert.equal(customDeploy.cost, null);

		// GET redacts keys and classifyKeys hides AZURE_OPENAI_KEY_* from unknownRows
		const getBody = (await http.azureEndpointsGet().json()) as { endpoints: Array<{ id: string; keyPresent: boolean }> };
		assert.equal(getBody.endpoints.length, 2);
		assert.ok(!JSON.stringify(getBody).includes(keyEast));
		assert.ok(!JSON.stringify(getBody).includes(keyWest));
		const classified = classifyKeys(server.keyStatuses(), server.providerKeyList());
		assert.equal(classified.unknownRows.some((r) => isAzureEndpointEnvVar(r.id)), false);

		// Disconnect removes only East US 2 and leaves Foundry West US intact
		const del = await http.azureEndpointsMutation(req("DELETE", { id: "azure-east-us-2" }));
		assert.equal(del.status, 200);
		assert.equal(server.providerKeyPresent("azure-east-us-2"), false);
		assert.equal(server.providerKeyPresent("azure-foundry-west-us"), true);
		assert.equal(models.piModels().getProvider("azure-east-us-2"), undefined);
		assert.ok(models.piModels().getProvider("azure-foundry-west-us"));
	});

	it("saves nothing when discovery yields no models or Responses probe fails", async () => {
		const empty = await http.azureEndpointsMutation(
			req("POST", { name: "Empty", baseUrl: "https://empty.openai.azure.com", key: "az-empty-secret-key-1234" }),
			{ discover: async () => ({ ok: true, ids: ["text-embedding-3-small"] }) },
		);
		assert.equal(empty.status, 502);
		assert.equal(fs.existsSync(SETTINGS_FILE), false);
		assert.equal(fs.existsSync(AUTH_FILE), false);

		const badProbe = await http.azureEndpointsMutation(
			req("POST", { name: "Bad", baseUrl: "https://bad.openai.azure.com", key: "az-bad-secret-key-1234", manualModels: "gpt-5.4" }),
			{
				discover: async () => ({ ok: true, ids: ["gpt-5.4"] }),
				check: async () => ({ ok: false, error: "Responses API check failed (gpt-5.4): 401" }),
			},
		);
		assert.equal(badProbe.status, 502);
		assert.equal(fs.existsSync(SETTINGS_FILE), false);
		assert.equal(fs.existsSync(AUTH_FILE), false);
	});
});
