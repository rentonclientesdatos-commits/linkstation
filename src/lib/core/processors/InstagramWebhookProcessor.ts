/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * src/lib/core/processors/InstagramWebhookProcessor.ts
 *
 * Instagram Webhook Processor
 * Handles two event types:
 *   1. Instagram DM (Messenger API for Instagram) — routes to InstagramAIProcessor
 *   2. Instagram Lead Ads — extracts lead data and saves to `lead` table
 */

import { createClient } from "@supabase/supabase-js";
import { getAuthServiceRoleKey } from "@/lib/auth-config";
import { instagramClient } from "@/lib/integrations/instagram/client";
import type {
  InstagramMessaging,
  InstagramLeadWebhookEntry,
} from "@/lib/integrations/instagram/types";

// ─── Admin Supabase ────────────────────────────────────────────────────────────

function getAdminSupabase() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw new Error("Missing SUPABASE_URL");
  return createClient(url, getAuthServiceRoleKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// ─── Tenant Resolution by IG Account ID or Page ID ────────────────────────────

async function findTenantByIgAccountId(candidateIds: string[]) {
  const ids = Array.from(new Set(candidateIds.filter(Boolean)));
  if (ids.length === 0) return null;

  const supabase = getAdminSupabase();

  // 1. Look in instagram_configurations table (match either ig_account_id or page_id)
  for (const candidateId of ids) {
    const { data: byIg } = await supabase
      .from("instagram_configurations" as any)
      .select("tenant_id, page_access_token, ig_account_id, page_id, ai_enabled")
      .eq("ig_account_id", candidateId)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();

    if (byIg) return byIg;

    const { data: byPage } = await supabase
      .from("instagram_configurations" as any)
      .select("tenant_id, page_access_token, ig_account_id, page_id, ai_enabled")
      .eq("page_id", candidateId)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();

    if (byPage) return byPage;
  }

  // 2. Fallback: scan tenant configs for instagram.igAccountId or pageId
  const { data: tenants } = await supabase.from("tenants").select("id, config");

  if (tenants) {
    for (const t of tenants) {
      const cfg = (t.config as any)?.instagram;
      if (!cfg) continue;
      const cfgIgId = cfg.igAccountId || cfg.ig_account_id;
      const cfgPageId = cfg.pageId || cfg.page_id;
      if (ids.includes(cfgIgId) || ids.includes(cfgPageId)) {
        return {
          tenant_id: t.id,
          page_access_token: cfg.pageAccessToken || cfg.page_access_token,
          ig_account_id: cfgIgId || ids[0],
          page_id: cfgPageId,
          ai_enabled: cfg.aiEnabled ?? true,
        };
      }
    }
  }

  return null;
}

// ─── Find Tenant by Page ID (for Lead Ads) ────────────────────────────────────

async function findTenantByPageId(pageId: string) {
  const supabase = getAdminSupabase();

  const { data: igConfig } = await supabase
    .from("instagram_configurations" as any)
    .select("tenant_id, page_access_token, ig_account_id, page_id, lead_ads_enabled")
    .eq("page_id", pageId)
    .eq("is_active", true)
    .limit(1)
    .maybeSingle();

  if (igConfig) return igConfig;

  // Fallback: scan tenant configs
  const { data: tenants } = await supabase.from("tenants").select("id, config");
  if (tenants) {
    for (const t of tenants) {
      const cfg = (t.config as any)?.instagram;
      const cPageId = cfg?.pageId || cfg?.page_id;
      if (cPageId === pageId) {
        return {
          tenant_id: t.id,
          page_access_token: cfg.pageAccessToken || cfg.page_access_token,
          ig_account_id: cfg.igAccountId || cfg.ig_account_id,
          page_id: pageId,
          lead_ads_enabled: cfg.leadAdsEnabled ?? true,
        };
      }
    }
  }

  return null;
}

// ─── Upsert Instagram Lead (or find existing) ─────────────────────────────────

async function upsertInstagramLead(
  tenantId: string,
  igsid: string,
  displayName: string | null,
  username: string | null,
  profilePic: string | null,
  source: "instagram_dm" | "instagram_lead_ad"
): Promise<{ id: string; is_ai_enabled: boolean } | null> {
  const supabase = getAdminSupabase();
  const nowIso = new Date().toISOString();

  // Check for existing lead by instagram_igsid in metadata
  const { data: existing, error: lookupError } = await supabase
    .from("lead")
    .select("id, nombre, apellido, photo_url, is_ai_enabled, metadata")
    .eq("tenant_id", tenantId)
    .contains("metadata", { instagram_igsid: igsid })
    .maybeSingle();

  if (lookupError) {
    console.error("[IG WEBHOOK] Error looking up existing IG lead:", lookupError);
  }

  if (existing?.id) {
    const updates: Record<string, unknown> = {
      fecha_actualizacion: nowIso,
    };
    if (displayName && (!existing.nombre || existing.nombre.startsWith("Instagram User"))) {
      const parts = displayName.trim().split(" ");
      updates.nombre = parts[0];
      updates.apellido = parts.slice(1).join(" ") || (username ? `@${username}` : "");
    }
    if (profilePic && !existing.photo_url) {
      updates.photo_url = profilePic;
    }

    await (supabase.from("lead") as any).update(updates).eq("id", existing.id);
    return {
      id: existing.id,
      is_ai_enabled: existing.is_ai_enabled ?? true,
    };
  }

  // Find default active AI agent for this tenant
  const { data: defaultAgent } = await supabase
    .from("ai_agents")
    .select("id")
    .eq("tenant_id", tenantId)
    .eq("status", "ACTIVE")
    .limit(1)
    .maybeSingle();

  const fullName = displayName || (username ? `@${username}` : `Instagram User (${igsid.slice(-6)})`);
  const parts = fullName.trim().split(" ");
  const firstName = parts[0];
  const lastName = parts.slice(1).join(" ") || (username && displayName ? `@${username}` : "");
  const avatarUrl =
    profilePic ||
    `https://ui-avatars.com/api/?name=${encodeURIComponent(fullName)}&background=random&color=fff&size=128`;

  // Create new lead matching the exact `lead` table schema
  const { data: newLead, error } = await (supabase.from("lead") as any)
    .insert({
      tenant_id: tenantId,
      nombre: firstName,
      apellido: lastName,
      photo_url: avatarUrl,
      origen: source === "instagram_lead_ad" ? "INSTAGRAM_LEAD_AD" : "INSTAGRAM_DM",
      tipo_lead: "NUEVO",
      is_ai_enabled: true,
      metadata: {
        channel: "instagram",
        instagram_igsid: igsid,
        instagram_username: username || null,
        source,
        ai_agent_id: defaultAgent?.id || null,
        connected_at: nowIso,
      },
      fecha_ingreso_crm: nowIso,
      fecha_creacion: nowIso,
      fecha_actualizacion: nowIso,
    })
    .select("id, is_ai_enabled")
    .single();

  if (error) {
    console.error("[IG WEBHOOK] Error creating lead:", error);
    return null;
  }

  return newLead ? { id: newLead.id, is_ai_enabled: newLead.is_ai_enabled ?? true } : null;
}

// ─── Save Incoming DM to chat_messages & conversaciones_instagram ─────────────

async function saveIncomingDM(
  tenantId: string,
  leadId: string,
  igsid: string,
  text: string,
  messageId: string
) {
  const supabase = getAdminSupabase();

  // Deduplicate if Meta retries the same webhook message id
  if (messageId) {
    const { data: dup } = await supabase
      .from("chat_messages")
      .select("id")
      .eq("lead_id", leadId)
      .contains("metadata", { meta_message_id: messageId })
      .maybeSingle();

    if (dup?.id) {
      console.log(`[IG WEBHOOK] Skipping duplicate message_id: ${messageId}`);
      return false;
    }
  }

  const { error: msgError } = await (supabase.from("chat_messages") as any).insert({
    tenant_id: tenantId,
    lead_id: leadId,
    direction: "INBOUND",
    message_type: "TEXT",
    content: text,
    sent_by: "CLIENT",
    status: "READ",
    metadata: {
      channel: "instagram",
      meta_id: messageId,
      meta_message_id: messageId,
    },
  });

  if (msgError) {
    console.error("[IG WEBHOOK] Error saving incoming DM to chat_messages:", msgError);
  }

  // Also append to consolidated chat summary
  try {
    const { ChatSummaryService } = await import("@/lib/services/knowledge-base");
    await ChatSummaryService.appendMessage(tenantId, leadId, "Usuario", text);
  } catch (summaryErr) {
    console.warn("[IG WEBHOOK] ChatSummaryService.appendMessage warning:", summaryErr);
  }

  // Upsert conversaciones_instagram record
  try {
    const { data: existingConv } = await (supabase.from("conversaciones_instagram") as any)
      .select("id")
      .eq("tenant_id", tenantId)
      .eq("id_lead", leadId)
      .maybeSingle();

    if (existingConv?.id) {
      await (supabase.from("conversaciones_instagram") as any)
        .update({ fecha_ultimo_mensaje: new Date().toISOString(), estado: "ACTIVA" })
        .eq("id", existingConv.id);
    } else {
      await (supabase.from("conversaciones_instagram") as any).insert({
        tenant_id: tenantId,
        id_lead: leadId,
        ig_igsid: igsid,
        fecha_ultimo_mensaje: new Date().toISOString(),
        estado: "ACTIVA",
      });
    }
  } catch (convErr) {
    console.warn("[IG WEBHOOK] conversaciones_instagram upsert warning:", convErr);
  }

  return true;
}

// ─── Process Instagram DM ─────────────────────────────────────────────────────

export async function processIncomingInstagramDM(
  entryId: string,
  messaging: InstagramMessaging
): Promise<void> {
  const senderIgsid = messaging.sender?.id;
  const recipientId = messaging.recipient?.id;
  const message = messaging.message;

  if (!senderIgsid) return;
  // Skip echo messages (messages sent by the page itself)
  if (message?.is_echo) return;
  // Skip read/delivery receipts without content
  const postbackText = messaging.postback?.title || messaging.postback?.payload;
  if (!message?.text && !message?.attachments && !postbackText) return;

  const text = message?.text || postbackText || "[Adjunto recibido]";
  const messageId = message?.mid || `ig_${senderIgsid}_${messaging.timestamp || Date.now()}`;

  console.log(`[IG WEBHOOK] 📥 DM entryId=${entryId} recipient=${recipientId} from=${senderIgsid}: "${text}"`);

  // 1. Find tenant by IG account ID or Page ID
  const tenantConfig = await findTenantByIgAccountId([entryId, recipientId || ""]);
  if (!tenantConfig) {
    console.warn(`[IG WEBHOOK] No tenant found for entryId=${entryId}, recipientId=${recipientId}`);
    try {
      const supabase = getAdminSupabase();
      const { data: anyTenant } = await supabase.from("tenants").select("id").limit(1).maybeSingle();
      if (anyTenant?.id) {
        const { GlobalLogger } = await import("../logger");
        await GlobalLogger.warn(
          anyTenant.id,
          "INSTAGRAM",
          `IG Webhook recibido pero no coincide con ningún cliente conectado (entryId=${entryId}, recipient=${recipientId})`,
          { entryId, recipientId, senderIgsid }
        );
      }
    } catch {}
    return;
  }

  const {
    tenant_id: tenantId,
    page_access_token: pageAccessToken,
    ig_account_id: resolvedIgId,
    ai_enabled: aiEnabled,
  } = tenantConfig;

  const activeIgId = resolvedIgId || entryId;

  // 2. Get user profile for display name
  const profile = await instagramClient.getUserProfile(senderIgsid, {
    pageAccessToken,
    igAccountId: activeIgId,
  });
  const displayName = profile?.name || null;
  const username = profile?.username || null;
  const profilePic = profile?.profile_pic || null;

  // 3. Upsert lead
  const lead = await upsertInstagramLead(
    tenantId,
    senderIgsid,
    displayName,
    username,
    profilePic,
    "instagram_dm"
  );
  if (!lead) return;

  // 4. Save incoming message
  const saved = await saveIncomingDM(tenantId, lead.id, senderIgsid, text, messageId);
  if (!saved) return;

  try {
    const { GlobalLogger } = await import("../logger");
    await GlobalLogger.info(tenantId, "INSTAGRAM", `Instagram Inbound DM de ${displayName || username || senderIgsid}`, {
      lead_id: lead.id,
      content: text.substring(0, 100),
      is_ai_enabled: lead.is_ai_enabled,
    });
  } catch {}

  // 5. Mark as seen
  await instagramClient.markSeen(senderIgsid, { pageAccessToken, igAccountId: activeIgId });

  // 6. Trigger AI response if enabled at both integration & lead level (await so serverless doesn't kill it)
  if (aiEnabled !== false && lead.is_ai_enabled) {
    const { generateAIInstagramResponse } = await import("./InstagramAIProcessor");
    await generateAIInstagramResponse(
      tenantId,
      lead.id,
      senderIgsid,
      text,
      pageAccessToken,
      activeIgId
    ).catch((err) => console.error("[IG WEBHOOK] AI processor error:", err));
  }
}

// ─── Process Instagram Lead Ad ────────────────────────────────────────────────

export async function processInstagramLeadAd(entry: InstagramLeadWebhookEntry): Promise<void> {
  const supabase = getAdminSupabase();

  for (const change of entry.changes) {
    if (change.field !== "leadgen") continue;

    const { leadgen_id, page_id, form_id, ad_name, campaign_name } = change.value;
    console.log(`[IG WEBHOOK] 📋 Lead Ad received: ${leadgen_id} (page: ${page_id})`);

    // 1. Find tenant by page ID
    const tenantConfig = await findTenantByPageId(page_id);
    if (!tenantConfig) {
      console.warn(`[IG WEBHOOK] No tenant found for page_id: ${page_id}`);
      continue;
    }

    const { tenant_id: tenantId, page_access_token: pageAccessToken } = tenantConfig;

    // 2. Fetch full lead data from Meta API
    let leadData;
    try {
      leadData = await instagramClient.getLeadAdData(leadgen_id, pageAccessToken);
    } catch (err) {
      console.error("[IG WEBHOOK] Failed to retrieve lead ad data:", err);
      continue;
    }

    // 3. Parse field_data into key-value
    const fields: Record<string, string> = {};
    for (const field of leadData.field_data || []) {
      fields[field.name] = field.values?.[0] || "";
    }

    const fullName = fields.full_name || fields.name || fields.nombre || "Lead Instagram";
    const parts = fullName.trim().split(" ");
    const nombre = parts[0];
    const apellido = parts.slice(1).join(" ");
    const email = fields.email || fields.correo || "";
    const telefono = fields.phone_number || fields.phone || fields.telefono || "";

    // 4. Upsert lead in DB (matching real `lead` table schema)
    const { data: existing } = await supabase
      .from("lead")
      .select("id")
      .eq("tenant_id", tenantId)
      .contains("metadata", { leadgen_id })
      .maybeSingle();

    if (existing?.id) {
      console.log(`[IG WEBHOOK] Lead ad already processed: ${leadgen_id}`);
      continue;
    }

    const nowIso = new Date().toISOString();
    const { data: newLead, error } = await (supabase.from("lead") as any)
      .insert({
        tenant_id: tenantId,
        nombre,
        apellido,
        email: email || null,
        telefono: telefono || null,
        origen: "INSTAGRAM_LEAD_AD",
        tipo_lead: "NUEVO",
        is_ai_enabled: true,
        metadata: {
          channel: "instagram",
          leadgen_id,
          form_id,
          ad_name: ad_name || null,
          campaign_name: campaign_name || null,
          raw_fields: fields,
          source: "instagram_lead_ad",
          captured_at: nowIso,
        },
        fecha_ingreso_crm: nowIso,
        fecha_creacion: nowIso,
        fecha_actualizacion: nowIso,
      })
      .select("id")
      .single();

    if (error) {
      console.error("[IG WEBHOOK] Error saving lead ad:", error);
      continue;
    }

    console.log(`[IG WEBHOOK] ✅ Lead Ad saved: ${newLead?.id} — ${fullName}`);

    // 5. Log the event
    await (supabase.from("system_logs") as any)
      .insert({
        tenant_id: tenantId,
        level: "INFO",
        message: `Nuevo lead de Instagram Lead Ad: ${fullName}`,
        metadata: { leadId: newLead?.id, leadgen_id, form_id, fields },
      })
      .catch(() => {});
  }
}
