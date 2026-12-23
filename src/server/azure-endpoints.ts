/**
 * Multi-endpoint Azure OpenAI / Foundry provider composition: each configured
 * regional endpoint registers its own pi-ai provider (`azure-<slug>`) over
 * `azure-openai-responses`, with its own base URL, deployed model list, and
 * API key (`AZURE_OPENAI_KEY_<SLUG>`).
 *
 * - Matched deployment IDs inherit full metadata (limits, thinkingLevelMap,
 *   compat, pricing) from pi-ai's built-in `azure` catalog.
 * - Unlisted deployment IDs fall back to Responses reasoning + vision defaults.
 * - `auth.apiKey.resolve()` binds `AZURE_OPENAI_BASE_URL` per endpoint so
 *   multiple regional endpoints never collide with each other or a shell env.
 */

import { createModels, createProvider, type Api, type Model, type MutableModels, type Provider } from "@earendil-works/pi-ai";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { azureProvider } from "@earendil-works/pi-ai/providers/azure";
import { APP_IDENTITY, configureProviderSource, piModels } from "../agent/models.ts";
import { azureEndpointEnvVar, isAzureEndpointId } from "../core/auth-keys.ts";
import { normalizeAzureEndpointUrl, type AzureEndpointSettings } from "../core/settings.ts";
import { readSettings } from "../store/settings.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";

const AZURE_SOURCE = "azure-endpoints";
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Built-in pi-ai Azure Responses models (used for metadata + catalog intersection). */
export function azureBuiltinCatalog(): Model<Api>[] {
	return azureProvider().getModels().filter((m) => m.api === "azure-openai-responses");
}

/** Live key for one Azure endpoint (env first; keys.ts reflects saved auth.json). */
export function azureEndpointKey(id: string): string | undefined {
	return process.env[azureEndpointEnvVar(id)]?.trim() || undefined;
}

/** Fallback metadata for a custom/unlisted Azure OpenAI deployment ID. */
export function buildAzureFallbackModel(providerId: string, baseUrl: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "azure-openai-responses",
		provider: providerId,
		baseUrl,
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		},
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_050_000,
		maxTokens: 128_000,
		type: "chat",
	} as Model<Api>;
}

/** Map one deployment ID to a pi-ai model: inherit catalog metadata when known,
 *  else use Responses reasoning/vision defaults. */
export function toAzureEndpointModel(
	providerId: string,
	baseUrl: string,
	id: string,
	catalogById: ReadonlyMap<string, Model<Api>>,
): Model<Api> {
	const known = catalogById.get(id);
	if (known) {
		return { ...known, provider: providerId, baseUrl };
	}
	return buildAzureFallbackModel(providerId, baseUrl, id);
}

/** Build one named Azure OpenAI provider. */
export function buildAzureEndpointProvider(input: {
	id: string;
	name: string;
	baseUrl: string;
	models: readonly string[];
	catalog?: readonly Model<Api>[];
	key: () => string | undefined;
}): Provider<Api> {
	const catalog = input.catalog ?? azureBuiltinCatalog();
	const catalogById = new Map(catalog.map((m) => [m.id, m]));
	const envVar = azureEndpointEnvVar(input.id);
	return createProvider<Api>({
		id: input.id,
		name: input.name,
		baseUrl: input.baseUrl,
		auth: {
			apiKey: {
				name: `${input.name} API key`,
				resolve: async () => {
					const apiKey = input.key();
					return apiKey
						? {
							auth: { apiKey, baseUrl: input.baseUrl },
							env: { AZURE_OPENAI_BASE_URL: input.baseUrl },
							source: envVar,
						}
						: undefined;
				},
			},
		},
		models: input.models.map((id) => toAzureEndpointModel(input.id, input.baseUrl, id, catalogById)),
		api: azureOpenAIResponsesApi(),
	});
}

/** Stored Azure endpoints list (empty when none configured). */
export function azureEndpointsSettings(): AzureEndpointSettings[] {
	return readSettings()?.azureEndpoints ?? [];
}

/** Register the multi-endpoint Azure source into piModels(). */
export function installAzureEndpointsSource(): void {
	let fingerprint: string | undefined;
	let registered = new Set<string>();
	configureProviderSource({
		owns: isAzureEndpointId,
		sync(models: MutableModels) {
			const endpoints = azureEndpointsSettings();
			const next = JSON.stringify(endpoints);
			if (next === fingerprint) return;
			const nextIds = new Set(endpoints.map((e) => e.id));
			for (const oldId of registered) {
				if (!nextIds.has(oldId)) models.deleteProvider(oldId);
			}
			const catalog = azureBuiltinCatalog();
			for (const ep of endpoints) {
				models.setProvider(buildAzureEndpointProvider({
					id: ep.id,
					name: ep.name,
					baseUrl: ep.baseUrl,
					models: ep.models,
					catalog,
					key: () => azureEndpointKey(ep.id),
				}));
			}
			registered = nextIds;
			fingerprint = next;
		},
	}, AZURE_SOURCE);
}

/** Is this Azure endpoint registered AND its key present? */
export function azureEndpointAvailable(id: string): boolean {
	return piModels().getProvider(id) !== undefined && azureEndpointKey(id) !== undefined;
}

export type AzureDiscoverResult =
	| { ok: true; ids: string[] }
	| { ok: false; error: string; status?: number };

/** Probe GET {baseUrl}/models with Azure's api-key header. Redirects are
 *  refused so the key cannot follow a redirect to another host. */
export async function discoverAzureModels(baseUrl: string, apiKey: string): Promise<AzureDiscoverResult> {
	const base = normalizeAzureEndpointUrl(baseUrl);
	if (!base) return { ok: false, error: "Base URL must be a valid http(s) URL" };
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	try {
		const res = await fetch(`${base}/models`, {
			headers: { "api-key": apiKey },
			signal: controller.signal,
			redirect: "manual",
		});
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel();
			return { ok: false, error: "Discovery redirects are not allowed" };
		}
		if (!res.ok) {
			await res.body?.cancel();
			return { ok: false, error: `Endpoint returned HTTP ${res.status} for /models`, status: res.status };
		}
		const body = await readBoundedJson(res, 8 * 1024 * 1024);
		const rows = Array.isArray(body)
			? body
			: isRecord(body) && Array.isArray(body.data)
				? body.data
				: isRecord(body) && Array.isArray(body.models)
					? body.models
					: null;
		if (!rows) return { ok: false, error: "Endpoint response was not a model list" };
		const ids = rows
			.map((row) => (typeof row === "string" ? row : isRecord(row) && typeof row.id === "string" ? row.id : "").trim())
			.filter(Boolean);
		return { ok: true, ids: [...new Set(ids)] };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof CustomBodyLimitError
				? err.message
				: controller.signal.aborted
					? "Endpoint timed out"
					: "Discovery request failed",
		};
	} finally {
		clearTimeout(timer);
	}
}

/** Intersect /models output with pi-ai's Azure catalog, then merge in manual
 *  deployment IDs (preserving user-typed unlisted deployments). */
export function resolveAzureConnectModels(
	catalog: readonly Model<Api>[],
	discoveredIds: readonly string[],
	manualIds: readonly string[],
): string[] {
	const catalogIds = new Set(catalog.map((m) => m.id));
	const kept = new Set<string>();
	for (const id of discoveredIds) {
		if (catalogIds.has(id)) kept.add(id);
	}
	for (const id of manualIds) {
		if (id.trim()) kept.add(id.trim());
	}
	return [...kept].sort((a, b) => a.localeCompare(b));
}

/** Pick the cheapest catalog-matched model (or first model) for the Connect probe. */
export function pickAzureProbeModel(catalog: readonly Model<Api>[], ids: readonly string[]): string | undefined {
	if (!ids.length) return undefined;
	const byId = new Map(catalog.map((m) => [m.id, m]));
	const matched = ids
		.map((id) => byId.get(id))
		.filter((m): m is Model<Api> => m !== undefined)
		.sort((a, b) => a.cost.output - b.cost.output || a.id.localeCompare(b.id));
	return matched[0]?.id ?? ids[0];
}

export type AzureCheckResult =
	| { ok: true; checkedModel: string }
	| { ok: false; error: string };

/** Run one minimal Responses API call through pi-ai's Azure client before saving.
 *  Uses maxTokens: 16 (Azure/OpenAI Responses API minimum). */
export async function checkAzureResponses(input: {
	id: string;
	name: string;
	baseUrl: string;
	apiKey: string;
	modelId: string;
	catalog?: readonly Model<Api>[];
}): Promise<AzureCheckResult> {
	const provider = buildAzureEndpointProvider({
		id: input.id,
		name: input.name,
		baseUrl: input.baseUrl,
		models: [input.modelId],
		catalog: input.catalog,
		key: () => input.apiKey,
	});
	const models = createModels({ identity: APP_IDENTITY });
	models.setProvider(provider);
	const target = models.getModel(input.id, input.modelId);
	if (!target) return { ok: false, error: "Connect check model is unavailable." };
	try {
		const reply = await models.completeSimple(
			target,
			{ messages: [{ role: "user", content: "Reply with: ok", timestamp: Date.now() }] },
			{ maxTokens: 16, signal: AbortSignal.timeout(30_000) },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			return { ok: false, error: `Responses API check failed (${input.modelId}): ${reply.errorMessage ?? reply.stopReason}` };
		}
		return { ok: true, checkedModel: input.modelId };
	} catch (err) {
		return { ok: false, error: `Responses API check failed (${input.modelId}): ${err instanceof Error ? err.message : "request failed"}` };
	}
}
