/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, NextResponse } from "next/server";
import axios from "axios";
import { verifyOAuthState, extractTenantId } from "@/lib/integrations/crm/oauth/oauth-state";
import { getAdminSupabaseClient } from "@/lib/supabase/server";
import { getMetaOAuthBaseUrl } from "../auth/route";

const REDIRECT_PATH = "/api/integrations/instagram/callback";

/**
 * GET /api/integrations/instagram/callback
 * Handles Meta OAuth callback:
 * 1. Validates code and anti-CSRF state
 * 2. Exchanges code for short-lived access token
 * 3. Exchanges for long-lived access token (60 days)
 * 4. Resolves connected Facebook Page & Instagram Business Account
 * 5. Saves credentials in instagram_configurations / tenant config
 * 6. Subscribes page to webhook events
 */
export async function GET(req: NextRequest) {
  const baseUrl = getMetaOAuthBaseUrl(req);
  const url = new URL(req.url);
  const sp = url.searchParams;

  const error = sp.get("error");
  const errorDescription = sp.get("error_description") || sp.get("error_message");
  const code = sp.get("code");
  const state = sp.get("state");

  if (error) {
    console.error("[META AUTH CALLBACK] Error from Meta dialog:", { error, errorDescription });
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=${encodeURIComponent(errorDescription || error)}`
    );
  }

  if (!code || !state) {
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=missing_code_or_state`
    );
  }

  // Extract tenantId and verify anti-CSRF HMAC
  const tenantId = extractTenantId(state);
  const isValidState = tenantId ? verifyOAuthState(state, tenantId) : false;

  if (!tenantId || !isValidState) {
    console.error("[META AUTH CALLBACK] Invalid state signature or missing tenantId");
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=invalid_oauth_state`
    );
  }

  const appId =
    process.env.META_APP_ID ||
    process.env.NEXT_PUBLIC_META_APP_ID ||
    process.env.FACEBOOK_APP_ID;

  const appSecret =
    process.env.META_APP_SECRET ||
    process.env.INSTAGRAM_APP_SECRET ||
    process.env.WHATSAPP_APP_SECRET ||
    process.env.FACEBOOK_APP_SECRET;

  if (!appId || !appSecret || appSecret.includes("REPLACE_ME")) {
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=missing_meta_secret`
    );
  }

  const redirectUri = `${baseUrl}${REDIRECT_PATH}`;

  try {
    // 1. Exchange authorization code for user access token
    const tokenRes = await axios.get("https://graph.facebook.com/v20.0/oauth/access_token", {
      params: {
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: redirectUri,
        code,
      },
    });

    const shortLivedToken = tokenRes.data.access_token;
    if (!shortLivedToken) {
      throw new Error("No access_token returned by Meta");
    }

    // 2. Exchange short-lived token for long-lived user token (60 days)
    let longLivedToken = shortLivedToken;
    try {
      const exchangeRes = await axios.get("https://graph.facebook.com/v20.0/oauth/access_token", {
        params: {
          grant_type: "fb_exchange_token",
          client_id: appId,
          client_secret: appSecret,
          fb_exchange_token: shortLivedToken,
        },
      });
      if (exchangeRes.data?.access_token) {
        longLivedToken = exchangeRes.data.access_token;
      }
    } catch (exchangeErr) {
      console.warn("[META AUTH CALLBACK] Could not exchange for long-lived token, using short-lived token:", exchangeErr);
    }

    // 3. Query user's pages and linked Instagram accounts
    const pagesRes = await axios.get("https://graph.facebook.com/v20.0/me/accounts", {
      params: {
        access_token: longLivedToken,
        fields: "id,name,access_token,instagram_business_account{id,username,name}",
      },
    });

    const pages = (pagesRes.data as { data?: Array<{
      id: string;
      name: string;
      access_token: string;
      instagram_business_account?: { id: string; username?: string; name?: string };
    }> })?.data || [];

    if (pages.length === 0) {
      return NextResponse.redirect(
        `${baseUrl}/dashboard/settings/integrations/instagram?error=no_facebook_pages_found`
      );
    }

    // Prefer the first page that has an Instagram Business Account connected
    const selectedPage = pages.find((p) => p.instagram_business_account?.id) || pages[0];

    const pageId = selectedPage.id;
    const pageName = selectedPage.name;
    const pageAccessToken = selectedPage.access_token;
    const igAccount = selectedPage.instagram_business_account;
    const igAccountId = igAccount?.id || "";
    const igUsername = igAccount?.username || "";

    // 4. Save to Database (instagram_configurations and/or tenants.config)
    const supabase = await getAdminSupabaseClient();
    const configPayload = {
      tenant_id: tenantId,
      page_access_token: pageAccessToken,
      ig_account_id: igAccountId,
      page_id: pageId,
      webhook_verify_token: "linkstation_ig_webhook_2026",
      ai_enabled: true,
      lead_ads_enabled: true,
      is_active: true,
      updated_at: new Date().toISOString(),
    };

    try {
      const { data: existing } = await (supabase.from("instagram_configurations") as any)
        .select("id")
        .eq("tenant_id", tenantId)
        .maybeSingle();

      if (existing?.id) {
        await (supabase.from("instagram_configurations") as any)
          .update(configPayload)
          .eq("id", existing.id);
      } else {
        await (supabase.from("instagram_configurations") as any).insert({
          ...configPayload,
          created_at: new Date().toISOString(),
        });
      }
    } catch {
      // Fallback: tenant config JSON
      const { data: tenant } = await supabase
        .from("tenants")
        .select("config")
        .eq("id", tenantId)
        .single();

      const existingConfig = (tenant?.config as Record<string, unknown>) || {};
      await supabase
        .from("tenants")
        .update({
          config: {
            ...existingConfig,
            instagram: {
              pageAccessToken,
              igAccountId,
              pageId,
              webhookVerifyToken: "linkstation_ig_webhook_2026",
              aiEnabled: true,
              leadAdsEnabled: true,
              connectedAt: new Date().toISOString(),
            },
          },
        } as never)
        .eq("id", tenantId);
    }

    // 5. Try auto-subscribing page to webhook fields
    try {
      await axios.post(
        `https://graph.facebook.com/v20.0/${pageId}/subscribed_apps`,
        null,
        {
          params: {
            subscribed_fields: "messages,messaging_postbacks,leadgen",
            access_token: pageAccessToken,
          },
        }
      );
    } catch (subErr) {
      console.warn("[META AUTH CALLBACK] Auto-subscription warning (non-blocking):", subErr);
    }

    const accountParam = encodeURIComponent(pageName);
    const igParam = encodeURIComponent(igUsername || igAccountId);
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?success=oauth_connected&account=${accountParam}&ig=${igParam}`
    );
  } catch (err: unknown) {
    const errorMsg =
      (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message ||
      (err as Error).message ||
      "error_exchanging_token";
    console.error("[META AUTH CALLBACK] Error exchanging token:", errorMsg);
    return NextResponse.redirect(
      `${baseUrl}/dashboard/settings/integrations/instagram?error=${encodeURIComponent(errorMsg)}`
    );
  }
}
