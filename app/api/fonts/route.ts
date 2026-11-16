/** GET /api/fonts — host OS font families + upright weights for Appearance. */
import { listInstalledFonts } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	return Response.json(
		{ fonts: await listInstalledFonts() },
		{ headers: { "Cache-Control": "private, max-age=300" } },
	);
}
