/**
 * Google Vertex AI (ADC) provider composition: wraps pi-ai's built-in
 * google-vertex catalog with user-configured project, location, optional
 * credentials file path, and optional extra preview model IDs (e.g.
 * gemini-helium). Injects GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION (and
 * optional GOOGLE_APPLICATION_CREDENTIALS) per request via auth.resolve() so
 * the packaged Electron app works even when launchd drops shell env vars.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createModels, createProvider, type Api, type Model, type MutableModels, type Provider } from "@earendil-works/pi-ai";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { APP_IDENTITY, configureProviderSource, piModels } from "../agent/models.ts";
import { GOOGLE_VERTEX_PROVIDER } from "../core/auth-keys.ts";
import type { GoogleVertexSettings } from "../core/settings.ts";
import { readSettings } from "../store/settings.ts";

export interface ResolvedGoogleVertexSettings {
	project: string;
	location: string;
	credentialsPath?: string;
	extraModels: string[];
}

/** Standard gcloud ADC path on macOS/Linux (and %APPDATA% on Windows). */
export function defaultAdcPath(): string {
	if (process.platform === "win32" && process.env.APPDATA) {
		return path.join(/* turbopackIgnore: true */ process.env.APPDATA, "gcloud", "application_default_credentials.json");
	}
	return path.join(/* turbopackIgnore: true */ os.homedir(), ".config", "gcloud", "application_default_credentials.json");
}

/** Resolve an optional user-provided credentials path (expanding ~/), or the
 *  default gcloud ADC path when omitted. */
export function resolveAdcPath(customPath?: string): string {
	const trimmed = customPath?.trim();
	if (!trimmed) return defaultAdcPath();
	if (trimmed === "~") return os.homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return path.join(/* turbopackIgnore: true */ os.homedir(), trimmed.slice(2));
	}
	return path.resolve(/* turbopackIgnore: true */ trimmed);
}

/** Check that the ADC / service-account JSON file exists and is readable. */
export function adcCredentialsPresent(customPath?: string): boolean {
	try {
		const target = resolveAdcPath(customPath);
		return fs.statSync(/* turbopackIgnore: true */ target).isFile();
	} catch {
		return false;
	}
}

/** Extra preview Vertex model (e.g. gemini-helium) not yet in pi-ai's built-in
 *  Vertex catalog: carries Gemini 3/4 Vertex reasoning, vision, and 1M context
 *  defaults. Pricing is left at 0 (unknown) and mapped to null in ModelDto. */
export function buildExtraVertexModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "google-vertex",
		provider: GOOGLE_VERTEX_PROVIDER.id,
		baseUrl: "",
		reasoning: true,
		thinkingLevelMap: {
			off: null,
			minimal: "minimal",
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		},
		compat: {
			thinkingConfig: "level",
			requiresToolCallId: true,
			supportsStrictMode: true,
		},
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		inputLimits: {
			images: {
				resize: {
					maxWidth: 2000,
					maxHeight: 2000,
					maxBytes: 4_718_592,
					jpegQuality: 80,
				},
			},
		},
		type: "chat",
	} as Model<Api>;
}

/** Built-in pi-ai Vertex models plus any user-configured extra model IDs. */
export function mergeVertexModels(
	builtinCatalog: readonly Model<Api>[],
	extraModels: readonly string[] = [],
): Model<Api>[] {
	const seen = new Set(builtinCatalog.map((m) => m.id));
	const extras: Model<Api>[] = [];
	for (const raw of extraModels) {
		const id = raw.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		extras.push(buildExtraVertexModel(id));
	}
	return [...builtinCatalog, ...extras];
}

/** Build the configured google-vertex provider. `auth.apiKey.resolve()` binds
 *  project, location, and optional credentials path into options.env so every
 *  request runs with the configured GCP context (no shell env required). */
export function buildGoogleVertexProvider(input: {
	project: string;
	location: string;
	credentialsPath?: string;
	extraModels?: readonly string[];
	catalog?: readonly Model<Api>[];
}): Provider<Api> {
	const baseCatalog = input.catalog ?? googleVertexProvider().getModels();
	const models = mergeVertexModels(baseCatalog, input.extraModels);
	const resolvedCreds = input.credentialsPath?.trim() ? resolveAdcPath(input.credentialsPath) : undefined;
	return createProvider<Api>({
		id: GOOGLE_VERTEX_PROVIDER.id,
		name: GOOGLE_VERTEX_PROVIDER.label,
		auth: {
			apiKey: {
				name: "Google Cloud ADC",
				resolve: async () => ({
					auth: {},
					env: {
						GOOGLE_CLOUD_PROJECT: input.project,
						GOOGLE_CLOUD_LOCATION: input.location,
						...(resolvedCreds ? { GOOGLE_APPLICATION_CREDENTIALS: resolvedCreds } : {}),
					},
					source: resolvedCreds ? "google-vertex-credentials-file" : "google-vertex-adc",
				}),
			},
		},
		models,
		api: googleVertexApi(),
	});
}

/** The usable stored Vertex config, or undefined when not configured. */
export function googleVertexSettings(): ResolvedGoogleVertexSettings | undefined {
	const s: GoogleVertexSettings | undefined = readSettings()?.googleVertex;
	if (!s?.project?.trim() || !s.location?.trim()) return undefined;
	return {
		project: s.project.trim(),
		location: s.location.trim(),
		...(s.credentialsPath?.trim() ? { credentialsPath: s.credentialsPath.trim() } : {}),
		extraModels: s.extraModels ?? [],
	};
}

/** Register the Vertex source: overrides pi-ai's built-in google-vertex when
 *  configured, and restores the plain built-in on disconnect (never deletes it,
 *  so direct engine tests stay intact). */
export function installGoogleVertexSource(): void {
	let fingerprint: string | undefined;
	configureProviderSource({
		owns: () => false,
		sync(models: MutableModels) {
			const s = googleVertexSettings();
			const next = JSON.stringify(s ?? null);
			if (next === fingerprint) return;
			if (s) {
				models.setProvider(buildGoogleVertexProvider({
					project: s.project,
					location: s.location,
					credentialsPath: s.credentialsPath,
					extraModels: s.extraModels,
				}));
			} else if (fingerprint !== undefined) {
				models.setProvider(googleVertexProvider());
			}
			fingerprint = next;
		},
	}, GOOGLE_VERTEX_PROVIDER.id);
}

/** Configured with project + location AND its ADC file is present on disk. */
export function googleVertexAvailable(): boolean {
	const s = googleVertexSettings();
	if (!s) return false;
	piModels();
	return adcCredentialsPresent(s.credentialsPath);
}

/** Pick the cheapest built-in Vertex model for the Connect verification call. */
export function cheapestVertexModel(catalog: readonly Model<Api>[]): Model<Api> | undefined {
	return [...catalog].sort((a, b) => a.cost.output - b.cost.output || a.id.localeCompare(b.id))[0];
}

export type VertexCheckResult =
	| { ok: true; checkedModel: string }
	| { ok: false; error: string };

/** Verify ADC file + live 1-turn Vertex call through pi-ai before saving. */
export async function checkGoogleVertexConnection(input: {
	project: string;
	location: string;
	credentialsPath?: string;
	extraModels?: readonly string[];
}): Promise<VertexCheckResult> {
	const targetPath = resolveAdcPath(input.credentialsPath);
	if (!adcCredentialsPresent(input.credentialsPath)) {
		return {
			ok: false,
			error: input.credentialsPath?.trim()
				? `Credentials file not found: ${targetPath}`
				: `Google Cloud ADC file not found at ${targetPath}. Run "gcloud auth application-default login" or provide a credentials JSON path.`,
		};
	}
	const builtin = googleVertexProvider().getModels();
	const probe = cheapestVertexModel(builtin) ?? mergeVertexModels(builtin, input.extraModels)[0];
	if (!probe) return { ok: false, error: "No Vertex AI model is available to verify the connection." };
	const provider = buildGoogleVertexProvider({
		project: input.project,
		location: input.location,
		credentialsPath: input.credentialsPath,
		extraModels: input.extraModels,
		catalog: [probe],
	});
	const models = createModels({ identity: APP_IDENTITY });
	models.setProvider(provider);
	const target = models.getModel(GOOGLE_VERTEX_PROVIDER.id, probe.id);
	if (!target) return { ok: false, error: "Connect check model is unavailable." };
	try {
		const reply = await models.completeSimple(
			target,
			{ messages: [{ role: "user", content: "Reply with: ok", timestamp: Date.now() }] },
			{ maxTokens: 16, signal: AbortSignal.timeout(30_000) },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			return { ok: false, error: `Vertex AI check failed (${probe.id}): ${reply.errorMessage ?? reply.stopReason}` };
		}
		return { ok: true, checkedModel: probe.id };
	} catch (err) {
		return { ok: false, error: `Vertex AI check failed (${probe.id}): ${err instanceof Error ? err.message : "request failed"}` };
	}
}
