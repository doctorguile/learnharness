import { googleVertexGet, googleVertexMutation } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = () => googleVertexGet();
export const POST = (request: Request) => googleVertexMutation(request);
export const DELETE = (request: Request) => googleVertexMutation(request);
