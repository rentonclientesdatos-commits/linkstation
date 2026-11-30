import { NextResponse } from "next/server";

/**
 * GET /api/integrations/instagram/check-oauth
 * Returns whether the META_APP_ID env var is configured.
 * Used by the Instagram settings page to show/hide the 1-Click OAuth button.
 */
export async function GET() {
  const appId =
    process.env.META_APP_ID ||
    process.env.NEXT_PUBLIC_META_APP_ID ||
    process.env.FACEBOOK_APP_ID;

  const appSecret =
    process.env.META_APP_SECRET ||
    process.env.INSTAGRAM_APP_SECRET ||
    process.env.WHATSAPP_APP_SECRET ||
    process.env.FACEBOOK_APP_SECRET;

  const enabled =
    !!appId &&
    !appId.includes("REPLACE_ME") &&
    !!appSecret &&
    !appSecret.includes("REPLACE_ME");

  return NextResponse.json({ enabled });
}
