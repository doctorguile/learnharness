import { azureEndpointsGet, azureEndpointsMutation } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = () => azureEndpointsGet();
export const POST = (request: Request) => azureEndpointsMutation(request);
export const DELETE = (request: Request) => azureEndpointsMutation(request);
