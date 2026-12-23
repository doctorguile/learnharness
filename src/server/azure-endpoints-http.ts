/** GET/POST/DELETE /api/azure-endpoints. GET never returns plaintext keys.
 *  POST verifies before saving: GET /models discovery (falling back to manual
 *  IDs if /models is restricted), catalog intersection + manual merge, then
 *  one minimal Responses API check. */

import { piModels } from "../agent/models.ts";
import {
	azureEndpointEnvVar,
	azureEndpointIdFromName,
	genericProviderKeyGuard,
	isAzureEndpointId,
} from "../core/auth-keys.ts";
import {
	normalizeAzureEndpointUrl,
	parseModelIds,
	type AzureEndpointSettings,
} from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import {
	azureBuiltinCatalog,
	azureEndpointsSettings,
	checkAzureResponses,
	discoverAzureModels,
	pickAzureProbeModel,
	resolveAzureConnectModels,
} from "./azure-endpoints.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
import { trustedMutationRequest } from "./custom-provider-http.ts";
import { deleteKey, keyStatuses, keyValue, saveKey } from "./keys.ts";

const failure = (error: string, status = 400) =>
	Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

function keySourceOf(envVar: string): "env" | "file" | "none" {
	return keyStatuses().find((s) => s.id === envVar)?.source ?? "none";
}

export function azureEndpointsGet(): Response {
	const endpoints = azureEndpointsSettings().map((ep) => {
		const envVar = azureEndpointEnvVar(ep.id);
		return {
			id: ep.id,
			name: ep.name,
			baseUrl: ep.baseUrl,
			models: ep.models,
			manualModels: ep.manualModels ?? [],
			envVar,
			keyPresent: keyValue(envVar) !== undefined,
			keySource: keySourceOf(envVar),
		};
	});
	return Response.json({ endpoints }, { headers: { "cache-control": "no-store" } });
}

function writeEndpoints(endpoints: AzureEndpointSettings[]): void {
	const { azureEndpoints: _old, ...rest } = readSettings() ?? { version: 1 };
	writeSettings(endpoints.length ? { ...rest, azureEndpoints: endpoints } : rest);
	piModels();
}

export interface AzureMutationDeps {
	discover?: typeof discoverAzureModels;
	check?: typeof checkAzureResponses;
}

export async function azureEndpointsMutation(
	request: Request,
	deps: AzureMutationDeps = {},
): Promise<Response> {
	if (!trustedMutationRequest(request)) {
		return failure("Endpoint configuration requires a trusted same-origin request.", 403);
	}
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
		return failure("JSON content-type is required.", 415);
	}
	const discoverFn = deps.discover ?? discoverAzureModels;
	const checkFn = deps.check ?? checkAzureResponses;
	try {
		const body = await readBoundedJson(request, 64 * 1024, request.method === "DELETE");
		if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
		const raw = body as Record<string, unknown>;

		if (request.method === "DELETE") {
			const id = typeof raw.id === "string" ? raw.id.trim() : "";
			if (!isAzureEndpointId(id)) return failure("Valid Azure endpoint id is required.");
			const existing = azureEndpointsSettings();
			const next = existing.filter((ep) => ep.id !== id);
			writeEndpoints(next);
			const envVar = azureEndpointEnvVar(id);
			if (keySourceOf(envVar) === "file") deleteKey(envVar);
			return Response.json({ ok: true });
		}

		if (request.method !== "POST") return failure("Unsupported method", 405);

		const name = typeof raw.name === "string" ? raw.name.trim() : "";
		if (!name) return failure("Endpoint name is required (e.g. East US 2).");
		const base = normalizeAzureEndpointUrl(typeof raw.baseUrl === "string" ? raw.baseUrl : "");
		if (!base) return failure("Base URL must be http(s), with no credentials, query or fragment.");
		if (raw.key !== undefined && typeof raw.key !== "string") return failure("API key must be a string.");

		const existing = azureEndpointsSettings();
		const editingId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
		if (editingId && !isAzureEndpointId(editingId)) return failure("Invalid Azure endpoint id.");
		const id = editingId ?? azureEndpointIdFromName(name);
		if (!id || !isAzureEndpointId(id)) {
			return failure("Endpoint name must include letters or digits.");
		}
		if (!editingId && existing.some((ep) => ep.id === id)) {
			return failure(`An Azure endpoint named "${id}" already exists. Choose a distinct name or edit the existing row.`, 409);
		}

		const envVar = azureEndpointEnvVar(id);
		const supplied = typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : undefined;
		if (supplied && keySourceOf(envVar) === "env") {
			return failure(`The environment supplies ${envVar}. Change the environment to replace it.`);
		}
		if (supplied) {
			const shape = genericProviderKeyGuard(envVar, supplied);
			if (!shape.ok) return failure(shape.error);
		}
		const key = supplied ?? keyValue(envVar)?.trim();
		if (!key) return failure(`Enter an API key (saved as ${envVar}).`);

		const manualModels = parseModelIds(raw.manualModels);
		const catalog = azureBuiltinCatalog();
		const found = await discoverFn(base, key);
		const discoveredIds = found.ok ? found.ids : [];
		const models = resolveAzureConnectModels(catalog, discoveredIds, manualModels);
		if (!models.length) {
			return failure(
				found.ok
					? "No matching built-in Azure models were listed by /models. Enter deployment IDs manually (e.g. gpt-5.4, gpt-6.1-sol)."
					: `${found.error}. Enter deployment IDs manually if /models is unavailable on this endpoint.`,
				502,
			);
		}

		const probeId = pickAzureProbeModel(catalog, models)!;
		const checked = await checkFn({ id, name, baseUrl: base, apiKey: key, modelId: probeId, catalog });
		if (!checked.ok) return failure(checked.error, 502);

		if (supplied) {
			const saved = saveKey(envVar, supplied);
			if (!saved.ok) return failure(saved.error);
		}

		const record: AzureEndpointSettings = {
			id,
			name,
			baseUrl: base,
			models,
			...(manualModels.length ? { manualModels } : {}),
		};
		const next = existing.some((ep) => ep.id === id)
			? existing.map((ep) => (ep.id === id ? record : ep))
			: [...existing, record];
		writeEndpoints(next);

		return Response.json({
			ok: true,
			id,
			models,
			checkedModel: checked.checkedModel,
			...(found.ok ? {} : { discoveryWarning: found.error }),
		});
	} catch (error) {
		return failure(
			error instanceof CustomBodyLimitError
				? "Configuration body exceeds 64 KiB."
				: error instanceof SyntaxError
					? "Invalid JSON body."
					: "Unable to save Azure OpenAI endpoint configuration.",
			error instanceof CustomBodyLimitError ? 413 : error instanceof SyntaxError ? 400 : 500,
		);
	}
}
