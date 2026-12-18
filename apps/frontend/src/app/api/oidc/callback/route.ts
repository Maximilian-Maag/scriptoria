import { forwardOidc } from "@/lib/http/oidcForward";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return forwardOidc(request, "/api/auth/oidc/callback");
}
