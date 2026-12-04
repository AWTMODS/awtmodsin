import { Pool } from "pg";
import { getNeonPool } from "./neon-compat";
import { getSiteSettings, resetDbClient, invalidateDbCache } from "./db";

export type DbProviderId = "neon" | "supabase" | "tertiary" | "prisma";

export interface DbProviderConfig {
  id: DbProviderId;
  name: string;
  role: "Primary" | "Secondary" | "Tertiary" | "Quaternary";
  configured: boolean;
  maskedHost: string | null;
}

export interface ProviderHealthReport {
  id: DbProviderId;
  name: string;
  role: string;
  configured: boolean;
  maskedHost: string | null;
  isActive: boolean;
  healthy: boolean;
  latencyMs: number | null;
  dbSizeBytes: number | null;
  dbSizeLabel: string;
  counts: {
    applications: number;
    versions: number;
    sources: number;
    categories: number;
    settings: number;
  } | null;
  quotaMetrics: {
    source: string;
    storageUsedBytes?: number | null;
    storageLimitBytes?: number | null;
    egressUsedBytes?: number | null;
    egressLimitBytes?: number | null;
    computeUsedSeconds?: number | null;
    computeLimitSeconds?: number | null;
  } | null;
  error?: string;
}

export interface InfraRoutingState {
  activeProvider: DbProviderId;
  autoFailoverEnabled: boolean;
  readOnlyMode: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncSource: DbProviderId | null;
  lastSyncTarget: DbProviderId | null;
  lastFailoverAt: string | null;
  lastVerifiedBackupAt: string | null;
}

const DEFAULT_ROUTING_STATE: InfraRoutingState = {
  activeProvider: "neon",
  autoFailoverEnabled: false,
  readOnlyMode: false,
  lastSyncAt: null,
  lastSyncStatus: null,
  lastSyncSource: null,
  lastSyncTarget: null,
  lastFailoverAt: null,
  lastVerifiedBackupAt: null,
};

export function getProviderConnectionString(id: DbProviderId): string | null {
  if (id === "neon") {
    return (process.env.DATABASE_URL || "").trim() || null;
  }
  if (id === "supabase") {
    return (process.env.SUPABASE_DATABASE_URL || process.env.SECONDARY_DATABASE_URL || "").trim() || null;
  }
  if (id === "tertiary") {
    return (process.env.TERTIARY_DATABASE_URL || "").trim() || null;
  }
  if (id === "prisma") {
    return (process.env.PRISMA_DATABASE_URL || process.env.QUATERNARY_DATABASE_URL || "").trim() || null;
  }
  return null;
}

function maskHost(connStr: string | null): string | null {
  if (!connStr) return null;
  try {
    const h = new URL(connStr).hostname;
    if (h.length <= 16) return h;
    return `${h.slice(0, 10)}...${h.slice(-14)}`;
  } catch {
    return "configured";
  }
}

export function listConfiguredProviders(): DbProviderConfig[] {
  const neonUrl = getProviderConnectionString("neon");
  const supaUrl = getProviderConnectionString("supabase");
  const tertUrl = getProviderConnectionString("tertiary");
  const prismaUrl = getProviderConnectionString("prisma");

  const list: DbProviderConfig[] = [
    {
      id: "neon",
      name: "Neon PostgreSQL",
      role: "Primary",
      configured: Boolean(neonUrl),
      maskedHost: maskHost(neonUrl),
    },
    {
      id: "supabase",
      name: "Supabase PostgreSQL",
      role: "Secondary",
      configured: Boolean(supaUrl),
      maskedHost: maskHost(supaUrl),
    },
  ];

  if (tertUrl) {
    list.push({
      id: "tertiary",
      name: "Tertiary PostgreSQL",
      role: "Tertiary",
      configured: true,
      maskedHost: maskHost(tertUrl),
    });
  }
  if (prismaUrl) {
    list.push({
      id: "prisma",
      name: "Prisma PostgreSQL",
      role: "Quaternary",
      configured: true,
      maskedHost: maskHost(prismaUrl),
    });
  }
  return list;
}

export async function getInfraRoutingState(): Promise<InfraRoutingState> {
  // Check primary Neon first, fallback to Supabase/Tertiary/Prisma if Neon is down
  for (const pid of ["neon", "supabase", "tertiary", "prisma"] as DbProviderId[]) {
    const url = getProviderConnectionString(pid);
    if (!url) continue;
    const pool = getNeonPool(url);
    if (!pool) continue;
    try {
      const res = await pool.query(
        `SELECT setting_value FROM site_settings WHERE setting_key = 'infra_routing_config' LIMIT 1`
      );
      if (res.rows[0]?.setting_value) {
        return { ...DEFAULT_ROUTING_STATE, ...res.rows[0].setting_value };
      }
      return { ...DEFAULT_ROUTING_STATE };
    } catch {
      continue;
    }
  }
  return { ...DEFAULT_ROUTING_STATE };
}

async function saveInfraRoutingState(state: InfraRoutingState): Promise<void> {
  for (const pid of ["neon", "supabase", "tertiary", "prisma"] as DbProviderId[]) {
    const url = getProviderConnectionString(pid);
    if (!url) continue;
    const pool = getNeonPool(url);
    if (!pool) continue;
    try {
      await pool.query(
        `INSERT INTO site_settings (setting_key, setting_value, updated_at)
         VALUES ('infra_routing_config', $1::jsonb, NOW())
         ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
        [JSON.stringify(state)]
      );
    } catch {}
  }
}

export async function logInfraAudit(
  eventType: string,
  status: "info" | "warning" | "critical" | "success",
  message: string,
  providerId?: DbProviderId,
  details: Record<string, any> = {}
) {
  const url = getProviderConnectionString(providerId || "neon") || getProviderConnectionString("neon");
  if (!url) return;
  const pool = getNeonPool(url);
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO infra_audit_logs (event_type, provider_id, status, message, details)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [eventType, providerId || null, status, message, JSON.stringify(details)]
    );
  } catch {}
}

export async function getInfraAuditLogs(limit = 30) {
  for (const pid of ["neon", "supabase", "tertiary", "prisma"] as DbProviderId[]) {
    const url = getProviderConnectionString(pid);
    if (!url) continue;
    const pool = getNeonPool(url);
    if (!pool) continue;
    try {
      const res = await pool.query(
        `SELECT id, event_type, provider_id, status, message, details, created_at
         FROM infra_audit_logs ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
      return res.rows;
    } catch {
      continue;
    }
  }
  return [];
}

async function sendInfraTelegramAlert(title: string, body: string) {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const adminChatId = settings.telegramAdminChatId || 1343548529;
    if (!token || !adminChatId) return;

    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminChatId,
        text: `🛡️ <b>AWTMods Infra Alert: ${title}</b>\n\n${body}\n\n🕒 <code>${new Date().toISOString()}</code>`,
        parse_mode: "HTML",
      }),
    }).catch(() => {});
  } catch {}
}

async function fetchNeonApiMetrics(): Promise<ProviderHealthReport["quotaMetrics"]> {
  const apiKey = (process.env.NEON_API_KEY || "").trim();
  const projectId = (process.env.NEON_PROJECT_ID || "").trim();
  if (!apiKey || !projectId) return null;
  try {
    const res = await fetch(`https://console.neon.tech/api/v2/projects/${projectId}`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const json = await res.json();
    const p = json?.project;
    if (!p) return null;
    return {
      source: "Neon Official API",
      storageUsedBytes: p.synthetic_storage_size ?? null,
      storageLimitBytes: p.quota?.logical_size_bytes ?? 512 * 1024 * 1024,
      egressUsedBytes: p.data_transfer_bytes ?? null,
      egressLimitBytes: p.quota?.data_transfer_bytes ?? 5 * 1024 * 1024 * 1024,
      computeUsedSeconds: p.compute_time_seconds ?? null,
      computeLimitSeconds: p.quota?.compute_time_seconds ?? null,
    };
  } catch {
    return null;
  }
}

export async function checkProviderHealth(
  id: DbProviderId,
  activeProvider: DbProviderId
): Promise<ProviderHealthReport> {
  const providers = listConfiguredProviders();
  const meta = providers.find((p) => p.id === id) || {
    id,
    name: id,
    role: "Secondary" as const,
    configured: false,
    maskedHost: null,
  };
  const connStr = getProviderConnectionString(id);

  if (!connStr) {
    return {
      ...meta,
      isActive: id === activeProvider,
      healthy: false,
      latencyMs: null,
      dbSizeBytes: null,
      dbSizeLabel: "Not configured",
      counts: null,
      quotaMetrics: null,
      error: `Missing environment variable for ${meta.name}`,
    };
  }

  const pool = getNeonPool(connStr);
  if (!pool) {
    return {
      ...meta,
      isActive: id === activeProvider,
      healthy: false,
      latencyMs: null,
      dbSizeBytes: null,
      dbSizeLabel: "Unavailable",
      counts: null,
      quotaMetrics: null,
      error: "Pool initialization failed",
    };
  }

  const start = Date.now();
  try {
    await pool.query("SELECT 1");
    const latencyMs = Date.now() - start;

    const statsRes = await pool.query(`
      SELECT
        pg_database_size(current_database())::bigint AS db_bytes,
        (SELECT count(*)::int FROM applications) AS apps,
        (SELECT count(*)::int FROM application_versions) AS vers,
        (SELECT count(*)::int FROM download_sources) AS sources,
        (SELECT count(*)::int FROM categories) AS cats,
        (SELECT count(*)::int FROM site_settings) AS settings
    `);
    const row = statsRes.rows[0];
    const dbBytes = Number(row?.db_bytes || 0);
    const dbSizeLabel =
      dbBytes >= 1024 * 1024
        ? `${(dbBytes / (1024 * 1024)).toFixed(2)} MB`
        : `${(dbBytes / 1024).toFixed(1)} KB`;

    const quotaMetrics = id === "neon" ? await fetchNeonApiMetrics() : null;

    return {
      ...meta,
      isActive: id === activeProvider,
      healthy: true,
      latencyMs,
      dbSizeBytes: dbBytes,
      dbSizeLabel,
      counts: {
        applications: row?.apps ?? 0,
        versions: row?.vers ?? 0,
        sources: row?.sources ?? 0,
        categories: row?.cats ?? 0,
        settings: row?.settings ?? 0,
      },
      quotaMetrics,
    };
  } catch (err: any) {
    return {
      ...meta,
      isActive: id === activeProvider,
      healthy: false,
      latencyMs: Date.now() - start,
      dbSizeBytes: null,
      dbSizeLabel: "Error",
      counts: null,
      quotaMetrics: null,
      error: err?.message || "Connection failed",
    };
  }
}

export async function syncDatabases(
  sourceId: DbProviderId,
  targetId: DbProviderId
): Promise<{ success: boolean; summary: Record<string, number>; error?: string }> {
  if (sourceId === targetId) {
    return { success: false, summary: {}, error: "Source and target cannot be the same provider" };
  }
  const srcUrl = getProviderConnectionString(sourceId);
  const dstUrl = getProviderConnectionString(targetId);
  if (!srcUrl || !dstUrl) {
    return { success: false, summary: {}, error: "Both source and target connection strings must be configured" };
  }

  const srcPool = getNeonPool(srcUrl) as Pool;
  const dstPool = getNeonPool(dstUrl) as Pool;
  const summary: Record<string, number> = {};

  try {
    const ordered: Array<[string, string]> = [
      ["admins", "id"],
      ["categories", "id"],
      ["applications", "id"],
      ["application_versions", "id"],
      ["download_sources", "id"],
      ["screenshots", "id"],
      ["application_reviews", "id"],
      ["downloads", "id"],
      ["reports", "id"],
      ["site_settings", "setting_key"],
    ];

    for (const [table, pk] of ordered) {
      const colsRes = await srcPool.query(
        `SELECT column_name, data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table]
      );
      const cols = colsRes.rows;
      if (!cols.length) continue;

      const { rows } = await srcPool.query(`SELECT * FROM "${table}"`);
      if (rows.length === 0) {
        summary[table] = 0;
        continue;
      }

      const colNames = cols.map((c) => c.column_name);
      const quotedCols = colNames.map((n) => `"${n}"`).join(", ");
      const updateCols = colNames
        .filter((n) => n !== pk)
        .map((n) => `"${n}" = EXCLUDED."${n}"`)
        .join(", ");

      const batchSize = 80;
      for (let i = 0; i < rows.length; i += batchSize) {
        const chunk = rows.slice(i, i + batchSize);
        const values: any[] = [];
        const tuples: string[] = [];
        let pIdx = 1;
        for (const r of chunk) {
          const ph = cols.map((c) => {
            let v = r[c.column_name];
            if (v !== null && v !== undefined && (c.data_type === "jsonb" || c.data_type === "json")) {
              v = JSON.stringify(v);
            }
            values.push(v);
            return `$${pIdx++}`;
          });
          tuples.push(`(${ph.join(", ")})`);
        }
        const sql = `INSERT INTO "${table}" (${quotedCols}) VALUES ${tuples.join(", ")} ON CONFLICT ("${pk}") DO UPDATE SET ${updateCols}`;
        await dstPool.query(sql, values);
      }
      summary[table] = rows.length;
    }

    const state = await getInfraRoutingState();
    await saveInfraRoutingState({
      ...state,
      lastSyncAt: new Date().toISOString(),
      lastSyncStatus: "verified_synced",
      lastSyncSource: sourceId,
      lastSyncTarget: targetId,
    });
    await logInfraAudit("sync", "success", `Synced ${sourceId} -> ${targetId}`, targetId, summary);
    return { success: true, summary };
  } catch (err: any) {
    const state = await getInfraRoutingState();
    await saveInfraRoutingState({
      ...state,
      lastSyncAt: new Date().toISOString(),
      lastSyncStatus: `failed: ${err?.message || "Unknown error"}`,
    });
    await logInfraAudit("sync_failed", "critical", `Sync failed (${sourceId} -> ${targetId}): ${err?.message}`, targetId);
    await sendInfraTelegramAlert(
      "Database Sync Failed",
      `Source: <b>${sourceId}</b> → Target: <b>${targetId}</b>\nError: <code>${err?.message || "Unknown"}</code>`
    );
    return { success: false, summary, error: err?.message || "Sync failed" };
  }
}

export async function switchActiveDatabase(
  targetId: DbProviderId,
  reason = "Manual switch by Admin"
): Promise<{ success: boolean; error?: string; report?: ProviderHealthReport }> {
  const current = await getInfraRoutingState();
  const report = await checkProviderHealth(targetId, current.activeProvider);

  if (!report.healthy) {
    await logInfraAudit("failover_blocked", "warning", `Blocked switch to ${targetId}: ${report.error}`, targetId);
    return { success: false, error: `Cannot switch to ${targetId}: ${report.error || "Unhealthy"}`, report };
  }

  if (!report.counts || report.counts.applications === 0) {
    await logInfraAudit("failover_blocked", "warning", `Blocked switch to ${targetId}: 0 applications found`, targetId);
    return {
      success: false,
      error: `Target ${targetId} has 0 applications. Run Sync first before switching.`,
      report,
    };
  }

  const nextState: InfraRoutingState = {
    ...current,
    activeProvider: targetId,
    readOnlyMode: false,
    lastFailoverAt: new Date().toISOString(),
  };

  await saveInfraRoutingState(nextState);
  resetDbClient(getProviderConnectionString(targetId) || undefined);
  invalidateDbCache();

  await logInfraAudit("switch_database", "success", `Switched active database to ${targetId} (${reason})`, targetId, {
    from: current.activeProvider,
    to: targetId,
    counts: report.counts,
  });

  await sendInfraTelegramAlert(
    "Active Database Switched",
    `Previous: <b>${current.activeProvider}</b>\nNew Active: <b>${targetId}</b>\nApps Verified: <b>${report.counts.applications}</b>\nReason: <i>${reason}</i>`
  );

  return { success: true, report };
}
