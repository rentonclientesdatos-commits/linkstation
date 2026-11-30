import { NextResponse } from "next/server";
import axios from "axios";

/**
 * POST /api/tenant/instagram-config/test
 * Tests an Access Token against Meta Graph API.
 * Supports:
 *  1. Page Access Token with linked instagram_business_account
 *  2. User Access Token (auto-resolves pages via /me/accounts)
 *  3. Direct verification via supplied igAccountId or pageId
 */
export async function POST(req: Request) {
  try {
    const { pageAccessToken, igAccountId, pageId } = await req.json();

    if (!pageAccessToken) {
      return NextResponse.json({ ok: false, error: "Falta el Access Token" }, { status: 400 });
    }

    const token = pageAccessToken.trim();

    // 1. Try standard /me with instagram_business_account
    try {
      const response = await axios.get("https://graph.facebook.com/v20.0/me", {
        params: {
          access_token: token,
          fields: "id,name,instagram_business_account",
        },
      });

      const data = response.data as {
        id: string;
        name: string;
        instagram_business_account?: { id: string };
      };

      if (data.instagram_business_account?.id) {
        return NextResponse.json({
          ok: true,
          pageId: data.id,
          name: data.name,
          igAccountId: data.instagram_business_account.id,
        });
      }
    } catch (meErr: unknown) {
      // If error is NOT #100 missing field, check if it's token expired/invalid
      const meError = (meErr as { response?: { data?: { error?: { code?: number; message?: string } } } })
        ?.response?.data?.error;

      if (meError?.code === 190) {
        return NextResponse.json({
          ok: false,
          error: "El token de acceso ha expirado o es inválido. Genera uno nuevo en Graph API Explorer.",
        });
      }
      // Continue to fallbacks if field does not exist
    }

    // 2. If user token was provided, try /me/accounts to find connected pages
    try {
      const accountsRes = await axios.get("https://graph.facebook.com/v20.0/me/accounts", {
        params: {
          access_token: token,
          fields: "id,name,access_token,instagram_business_account",
        },
      });

      const accounts = (accountsRes.data as { data?: Array<{
        id: string;
        name: string;
        access_token: string;
        instagram_business_account?: { id: string };
      }> })?.data || [];

      if (accounts.length > 0) {
        // Try to match the provided pageId or igAccountId, or pick the first one with an IG account
        const matched =
          accounts.find((a) => (pageId && a.id === pageId) || (igAccountId && a.instagram_business_account?.id === igAccountId)) ||
          accounts.find((a) => a.instagram_business_account?.id) ||
          accounts[0];

        if (matched) {
          return NextResponse.json({
            ok: true,
            pageId: matched.id,
            name: matched.name,
            igAccountId: matched.instagram_business_account?.id || igAccountId || null,
            pageAccessToken: matched.access_token,
            note: matched.instagram_business_account?.id
              ? `Página ${matched.name} vinculada con Instagram detectada.`
              : `Página ${matched.name} detectada, pero aún no tiene Instagram vinculado en Meta Business Suite.`,
          });
        }
      }
    } catch {
      // Not a user token with pages permissions, continue
    }

    // 3. If igAccountId is provided, test it directly with this token
    if (igAccountId) {
      try {
        const igRes = await axios.get(`https://graph.facebook.com/v20.0/${igAccountId.trim()}`, {
          params: {
            access_token: token,
            fields: "id,username,name",
          },
        });

        const igData = igRes.data as { id: string; username?: string; name?: string };
        if (igData.id) {
          return NextResponse.json({
            ok: true,
            pageId: pageId || null,
            name: igData.username || igData.name || `Instagram (${igData.id})`,
            igAccountId: igData.id,
          });
        }
      } catch {
        // Fall through
      }
    }

    // 4. If pageId is provided, test the page directly
    if (pageId) {
      try {
        const pageRes = await axios.get(`https://graph.facebook.com/v20.0/${pageId.trim()}`, {
          params: {
            access_token: token,
            fields: "id,name,instagram_business_account",
          },
        });
        const pageData = pageRes.data as { id: string; name: string; instagram_business_account?: { id: string } };
        return NextResponse.json({
          ok: true,
          pageId: pageData.id,
          name: pageData.name,
          igAccountId: pageData.instagram_business_account?.id || igAccountId || null,
        });
      } catch {
        // Fall through
      }
    }

    // 5. Try inspecting /me without the instagram_business_account field to give a friendly error
    try {
      const basicMe = await axios.get("https://graph.facebook.com/v20.0/me", {
        params: {
          access_token: token,
          fields: "id,name",
        },
      });
      const meData = basicMe.data as { id: string; name: string };
      return NextResponse.json({
        ok: false,
        error: `El token es válido para "${meData.name}", pero esta página no tiene una cuenta de Instagram Profesional vinculada en Meta Business Suite (business.facebook.com > Cuentas vinculadas > Instagram).`,
      });
    } catch {
      return NextResponse.json({
        ok: false,
        error: "El token es inválido o no tiene permisos de Instagram. Asegúrate de seleccionar tu Fan Page en Graph API Explorer y otorgar los permisos necesarios.",
      });
    }
  } catch (err: unknown) {
    const errorData = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data;
    const message = errorData?.error?.message || (err as Error).message || "Error al verificar credenciales con Meta";
    return NextResponse.json({ ok: false, error: message });
  }
}
