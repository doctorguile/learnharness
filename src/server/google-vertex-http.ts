/** GET/POST/DELETE /api/google-vertex.
 *  POST verifies ADC file presence + a live Vertex check before saving. */

import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { piModels } from "../agent/models.ts";
import { parseModelIds, type GoogleVertexSettings } from "../core/settings.ts";
import { readSettings, writeSettings } from "../store/settings.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
import { trustedMutationRequest } from "./custom-provider-http.ts";
import {
	adcCredentialsPresent,
	checkGoogleVertexConnection,
	defaultAdcPath,
	googleVertexSettings,
	mergeVertexModels,
	type VertexCheckResult,
} from "./google-vertex.ts";

const failure = (error: string, status = 400) =>
	Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export function googleVertexGet(): Response {
	const s = googleVertexSettings();
	const builtin = googleVertexProvider().getModels();
	const models = s ? mergeVertexModels(builtin, s.extraModels).map((m) => m.id) : [];
	return Response.json(
		{
			configured: Boolean(s),
			project: s?.project ?? "",
			location: s?.location ?? "",
			credentialsPath: s?.credentialsPath ?? "",
			extraModels: s?.extraModels ?? [],
			models,
			adcPresent: adcCredentialsPresent(s?.credentialsPath),
			defaultAdcPath: defaultAdcPath(),
		},
		{ headers: { "cache-control": "no-store" } },
	);
}

function writeSection(section: GoogleVertexSettings | undefined): void {
	const { googleVertex: _old, ...rest } = readSettings() ?? { version: 1 };
	writeSettings(section ? { ...rest, googleVertex: section } : rest);
	piModels();
}

export async function googleVertexMutation(
	request: Request,
	checkFn: typeof checkGoogleVertexConnection = checkGoogleVertexConnection,
): Promise<Response> {
	if (!trustedMutationRequest(request)) {
		return failure("Endpoint configuration requires a trusted same-origin request.", 403);
	}
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
		return failure("JSON content-type is required.", 415);
	}
	try {
		const body = await readBoundedJson(request, 64 * 1024, request.method === "DELETE");
		if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
		if (request.method === "DELETE") {
			writeSection(undefined);
			return Response.json({ ok: true });
		}
		if (request.method !== "POST") return failure("Unsupported method", 405);
		const raw = body as Record<string, unknown>;
		const project = typeof raw.project === "string" ? raw.project.trim() : "";
		const location = typeof raw.location === "string" ? raw.location.trim() : "";
		if (!project) return failure("Project ID is required.");
		if (!location) return failure("Location is required (e.g. global or us-central1).");
		if (raw.credentialsPath !== undefined && typeof raw.credentialsPath !== "string") {
			return failure("Credentials path must be a string.");
		}
		const credentialsPath = typeof raw.credentialsPath === "string" && raw.credentialsPath.trim()
			? raw.credentialsPath.trim()
			: undefined;
		const extraModels = parseModelIds(raw.extraModels);

		const checked: VertexCheckResult = await checkFn({ project, location, credentialsPath, extraModels });
		if (!checked.ok) return failure(checked.error, 502);

		writeSection({
			project,
			location,
			...(credentialsPath ? { credentialsPath } : {}),
			...(extraModels.length ? { extraModels } : {}),
		});
		const models = mergeVertexModels(googleVertexProvider().getModels(), extraModels).map((m) => m.id);
		return Response.json({ ok: true, models, checkedModel: checked.checkedModel });
	} catch (error) {
		return failure(
			error instanceof CustomBodyLimitError
				? "Configuration body exceeds 64 KiB."
				: error instanceof SyntaxError
					? "Invalid JSON body."
					: "Unable to save Google Vertex AI configuration.",
			error instanceof CustomBodyLimitError ? 413 : error instanceof SyntaxError ? 400 : 500,
		);
	}
}
