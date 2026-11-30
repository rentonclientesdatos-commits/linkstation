import { NextRequest, NextResponse } from "next/server";
import { generateOAuthState } from "@/lib/integrations/crm/oauth/oauth-state";
import { requireCurrentTenant } from "@/lib/integrations/sheets/session";

const REDIRECT_PATH = "/api/integrations/instagram/callback";

export function getMetaOAuthBaseUrl(req?: NextRequest): string {
  if (process.env.META_OAUTH_REDIRECT_BASE_URL) {
    return process.env.META_OAUTH_REDIRECT_BASE_URL;
  }
  if (process.env.NEXT_PUBLIC_APP_URL) {
    return process.env.NEXT_PUBLIC_APP_URL;
  }
  if (req) {
    const host = req.headers.get("x-forwarded-host") || req.headers.get("host");
    const proto = req.headers.get("x-forwarded-proto") || "http";
    if (host) return `${proto}://${host}`;
  }
  return "http://localhost:8500";
}

/**
 * GET /api/integrations/instagram/auth
 * Initiates the Meta (Facebook Login for Business / Instagram) OAuth dialog.
 */
export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    let tenantId = url.searchParams.get("tenantId");

    if (!tenantId) {
      try {
        const session = await requireCurrentTenant();
        tenantId = session.tenantId;
      } catch {
        const cookieTenant = req.cookies.get("esden-tenant-id")?.value;
        tenantId = cookieTenant || null;
      }
    }

    const baseUrl = getMetaOAuthBaseUrl(req);

    if (!tenantId) {
      return NextResponse.redirect(
        `${baseUrl}/dashboard/settings/integrations/instagram?error=no_tenant_selected`
      );
    }

    const appId =
      process.env.META_APP_ID ||
      process.env.NEXT_PUBLIC_META_APP_ID ||
      process.env.FACEBOOK_APP_ID;

    if (!appId || appId.includes("REPLACE_ME")) {
      return NextResponse.redirect(
        `${baseUrl}/dashboard/settings/integrations/instagram?error=missing_meta_app_id`
      );
    }

    const redirectUri = `${baseUrl}${REDIRECT_PATH}`;
    const state = generateOAuthState(tenantId);

    // Permissions needed for Instagram Messaging and Meta Lead Ads
    const scopes = [
      "pages_show_list",
      "pages_read_engagement",
      "pages_manage_metadata",
      "instagram_basic",
      "instagram_manage_messages",
      "pages_manage_ads",
      "leads_retrieval",
    ].join(",");

    const metaAuthUrl = new URL("https://www.facebook.com/v20.0/dialog/oauth");
    metaAuthUrl.searchParams.set("client_id", appId);
    metaAuthUrl.searchParams.set("redirect_uri", redirectUri);
    metaAuthUrl.searchParams.set("scope", scopes);
    metaAuthUrl.searchParams.set("response_type", "code");
    metaAuthUrl.searchParams.set("state", state);

    return NextResponse.redirect(metaAuthUrl.toString());
  } catch (err) {
    console.error("[META AUTH START] Error starting OAuth:", err);
    const baseUrl = getMetaOAuthBaseUrl(req);
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=oauth_start_failed`
    );
  }
}
