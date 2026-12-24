import { revalidatePath, revalidateTag, unstable_cache } from "next/cache";
import { getDbClient, getSiteSettings, getApplicationById, getAdminAppsList } from "@/lib/db";
import { isNewerVersion, compareVersions, isPlaceholderVersion } from "./version-comparator";
import { evaluateUpdateUrgency } from "./radar-urgency";

// Dynamic import helper for google-play-scraper
async function getGPlay() {
  const mod = await import("google-play-scraper");
  return (mod as any).default || mod;
}

export function decodeHtmlEntities(text: string | null | undefined): string {
  if (!text) return "";
  return String(text)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .trim();
}

/**
 * Fetches Google Play app details with automatic country fallback (e.g. "us" <-> "in")
 * so apps banned in one region (like CapCut in India) still resolve cleanly.
 */
export async function fetchPlayStoreDetail(
  gplay: any,
  appId: string,
  preferredCountry: "us" | "in" = "us"
): Promise<{ detail: any; country: string } | null> {
  const countries = preferredCountry === "in" ? ["in", "us"] : ["us", "in"];
  for (const country of countries) {
    try {
      const detail = await Promise.race([
        gplay.app({ appId, lang: "en", country }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
      ]);
      if (detail) {
        return { detail, country };
      }
    } catch {
      // Try next region fallback
    }
  }
  return null;
}

/**
 * Resolves the real version string when Google Play returns 'VARY' (Varies with device)
 */
export async function resolvePlayStoreVersion(
  gplay: any,
  appId: string,
  detail: any,
  country = "us"
): Promise<string | null> {
  const rawVer = detail?.version ? String(detail.version).trim() : "";
  if (rawVer && !isPlaceholderVersion(rawVer) && rawVer !== "1.0.0" && rawVer !== "1.0") {
    return rawVer;
  }
  const cleanRaw = rawVer.replace(/^v+/i, "").trim();
  if (cleanRaw === "1.0.0" || cleanRaw === "1.0") {
    return cleanRaw;
  }

  // 1. Try finding version numbers in recentChanges (e.g. "v14.43.8", "Version 14.43.8")
  if (detail?.recentChanges) {
    const match = String(detail.recentChanges).match(/v?(\d+\.\d+(?:\.\d+)+)/i);
    if (match && match[1]) {
      return match[1];
    }
  }

  // 2. Fetch newest user reviews from Play Store where actual installed versions are recorded
  try {
    const revs = await Promise.race([
      gplay.reviews({
        appId,
        sort: gplay.sort?.NEWEST,
        num: 25,
        country,
      }),
      new Promise<any>((resolve) => setTimeout(() => resolve({ data: [] }), 2500)),
    ]);
    if (revs?.data && Array.isArray(revs.data)) {
      const reviewVersions = revs.data
        .map((r: any) => (r.version ? String(r.version).trim() : ""))
        .filter((v: string) => v && !v.includes("VARY") && /\d+\.\d+/.test(v));

      if (reviewVersions.length > 0) {
        reviewVersions.sort((a: string, b: string) => compareVersions(b, a));
        return reviewVersions[0];
      }
    }
  } catch {
    // fallback
  }

  // 3. Fallback to updated date YYYY.MM.DD
  if (detail?.updated) {
    const updateDate = new Date(detail.updated);
    if (!isNaN(updateDate.getTime())) {
      const yyyy = updateDate.getFullYear();
      const mm = String(updateDate.getMonth() + 1).padStart(2, "0");
      const dd = String(updateDate.getDate()).padStart(2, "0");
      return `${yyyy}.${mm}.${dd}`;
    }
  }

  return null;
}

export interface RadarAppUpdate {
  appId: string;
  appName: string;
  slug: string;
  packageName: string;
  iconUrl?: string;
  currentModVersion: string;
  playStoreVersion: string;
  changelog?: string;
  detectedAt: string;
  lastNotifiedAt?: string;
  lastNotifiedVersion?: string;
  isMuted?: boolean;
  isUrgent?: boolean;
  urgentReason?: string;
  workflowStatus?: string;
}

export interface RadarState {
  lastScanAt: string;
  totalChecked: number;
  updatesCount: number;
  scanCursor?: number;
  updates: Record<string, RadarAppUpdate>; // keyed by appId
}

const RADAR_SETTING_KEY = "playstore_radar_state";

/**
 * Retrieves the current Radar status from site_settings
 */
export async function getRadarState(): Promise<RadarState> {
  const emptyState: RadarState = { lastScanAt: "", totalChecked: 0, updatesCount: 0, updates: {} };
  const supabase = getDbClient();
  if (!supabase) {
    return emptyState;
  }

  try {
    const fetchRadarRows = unstable_cache(
      async () => {
        const { data } = await supabase
          .from("site_settings")
          .select("setting_key, setting_value")
          .in("setting_key", [RADAR_SETTING_KEY, "radar_engine_full_state"]);
        return data || [];
      },
      ["playstore-radar-state"],
      { revalidate: 30, tags: ["radar-state"] }
    );
    const settingsRows = await fetchRadarRows();

    const radarRow = (settingsRows || []).find((r: any) => r.setting_key === RADAR_SETTING_KEY);
    const engineRow = (settingsRows || []).find((r: any) => r.setting_key === "radar_engine_full_state");

    const state: RadarState = (radarRow?.setting_value as RadarState) || {
      lastScanAt: "",
      totalChecked: 0,
      updatesCount: 0,
      updates: {},
    };

    // Cross-reference with radar_engine_full_state so apps already in modding workflow
    // (MODDING_STARTED, MODDED_COMPLETED, READY_TO_PUBLISH, MOD_RELEASED) are automatically muted and excluded
    if (engineRow?.setting_value?.apps && state.updates) {
      const apps = (engineRow.setting_value.apps || []) as any[];
      const statusMap = new Map<string, string>();
      const urgentMap = new Map<string, boolean | undefined>();
      for (const app of apps) {
        const isUrg = typeof app.is_urgent === "boolean" ? app.is_urgent : undefined;
        if (app.package_name) {
          statusMap.set(app.package_name.toLowerCase(), app.workflow_status);
          urgentMap.set(app.package_name.toLowerCase(), isUrg);
        }
        if (app.id) {
          statusMap.set(app.id.toLowerCase(), app.workflow_status);
          urgentMap.set(app.id.toLowerCase(), isUrg);
        }
        const rawId = (app.id || "").replace(/^radar-/, "");
        if (rawId) {
          statusMap.set(rawId.toLowerCase(), app.workflow_status);
          urgentMap.set(rawId.toLowerCase(), isUrg);
        }
      }

      const featuredById = new Map<string, { isFeatured: boolean; isTrending: boolean }>();
      const featuredByPkg = new Map<string, { isFeatured: boolean; isTrending: boolean }>();
      try {
        const catalogApps = await getAdminAppsList(1000);
        for (const cApp of catalogApps) {
          const flags = {
            isFeatured: Boolean(cApp.is_featured),
            isTrending: Boolean((cApp as any).is_trending),
          };
          if (cApp.id) featuredById.set(String(cApp.id).toLowerCase(), flags);
          if (cApp.package_name) featuredByPkg.set(String(cApp.package_name).trim().toLowerCase(), flags);
        }
      } catch {
        // Non-fatal
      }

      for (const [, update] of Object.entries(state.updates)) {
        if (!update) continue;
        const pkgKey = update.packageName?.toLowerCase();
        const idKey = update.appId?.toLowerCase();
        const pkgStatus = pkgKey ? statusMap.get(pkgKey) : undefined;
        const idStatus = idKey ? statusMap.get(idKey) : undefined;
        const status = pkgStatus || idStatus;
        const explicitUrgent =
          (pkgKey && urgentMap.get(pkgKey) !== undefined ? urgentMap.get(pkgKey) : undefined) ??
          (idKey && urgentMap.get(idKey) !== undefined ? urgentMap.get(idKey) : undefined);
        const flags =
          (idKey ? featuredById.get(idKey.replace(/^radar-/, "")) : undefined) ||
          (pkgKey ? featuredByPkg.get(pkgKey) : undefined);
        const evalUrg = evaluateUpdateUrgency({
          explicitIsUrgent: explicitUrgent,
          currentModVersion: update.currentModVersion,
          playStoreVersion: update.playStoreVersion,
          isFeatured: flags?.isFeatured,
          isTrending: flags?.isTrending,
          workflowStatus: status || update.workflowStatus,
          detectedAt: update.detectedAt,
        });
        update.isUrgent = evalUrg.isUrgent;
        update.urgentReason = evalUrg.reason;

        if (status && status !== "UPDATE_DETECTED") {
          update.workflowStatus = status;
          update.isMuted = true;
        } else if (status === "UPDATE_DETECTED") {
          update.workflowStatus = "UPDATE_DETECTED";
          update.isMuted = false;
        }
      }

      // Ensure any tracked app from engine that has an active UPDATE_DETECTED is present in state.updates
      for (const app of apps) {
        if (
          app.workflow_status === "UPDATE_DETECTED" &&
          isNewerVersion(
            app.current_play_store_version || "1.0.0",
            app.last_detected_version || "1.0.0"
          )
        ) {
          const rawId = (app.id || "").replace(/^radar-/, "");
          const existing =
            state.updates[rawId] ||
            state.updates[app.id] ||
            Object.values(state.updates).find(
              (u) => u.packageName?.toLowerCase() === app.package_name?.toLowerCase()
            );
          if (!existing) {
            state.updates[rawId] = {
              appId: rawId,
              appName: app.app_name,
              slug: app.slug || "",
              packageName: app.package_name,
              iconUrl: app.icon_url,
              currentModVersion: app.last_detected_version || "v1.0.0",
              playStoreVersion: app.current_play_store_version || "v1.0.0",
              detectedAt: app.last_detected_at || new Date().toISOString(),
              isMuted: false,
              isUrgent: Boolean(app.is_urgent),
              workflowStatus: "UPDATE_DETECTED",
            };
          }
        }
      }
    }

    // Count unmuted, pending actionable updates
    state.updatesCount = Object.values(state.updates || {}).filter(
      (u) => !u.isMuted && (!u.workflowStatus || u.workflowStatus === "UPDATE_DETECTED")
    ).length;

    return state;
  } catch (err) {
    console.warn("getRadarState error:", err);
    return emptyState;
  }
}

/**
 * Saves Radar status into site_settings
 */
export async function saveRadarState(state: RadarState): Promise<void> {
  const supabase = getDbClient();
  if (!supabase) return;

  await supabase.from("site_settings").upsert(
    {
      setting_key: RADAR_SETTING_KEY,
      setting_value: state,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "setting_key" }
  );

  try {
    revalidateTag("radar-state");
    revalidatePath("/admin");
    revalidatePath("/admin/apps");
  } catch {}
}

/**
 * Sends rich interactive Telegram alert to Admin
 */
export async function sendRadarAlertToAdmin(params: {
  app: any;
  currentVersion: string;
  newVersion: string;
  changelog?: string;
  adminChatId: number;
  botToken: string;
}): Promise<boolean> {
  const { app, currentVersion, newVersion, changelog, adminChatId, botToken } = params;

  const storeUrl = `https://play.google.com/store/apps/details?id=${app.package_name}`;

  const cleanChangelog = changelog
    ? changelog.replace(/<[^>]*>/g, "").trim().slice(0, 280)
    : "";

  const alertText = [
    `🚨 <b>PLAY STORE UPDATE DETECTED!</b>`,
    ``,
    `📦 <b>App:</b> ${app.name}`,
    `🏷️ <b>Current Mod on Site:</b> <code>${currentVersion}</code>`,
    `🚀 <b>New on Google Play:</b> <code>v${newVersion}</code>`,
    `🆔 <b>Package:</b> <code>${app.package_name}</code>`,
    cleanChangelog ? `\n📝 <b>What's New:</b>\n<i>${cleanChangelog}</i>` : ``,
    ``,
    `⏰ <b>Detected At:</b> ${new Date().toLocaleTimeString()} UTC`,
  ]
    .filter(Boolean)
    .join("\n");

  const inlineKeyboard = [
    [
      {
        text: `⚡ Quick Release v${newVersion}`,
        callback_data: `rdr_rel:${app.id}:${newVersion}`,
      },
    ],
    [
      {
        text: `📝 Auto-Draft Post (v${newVersion})`,
        callback_data: `rdr_draft:${app.id}:${newVersion}`,
      },
    ],
    [
      {
        text: `🔗 Open on Google Play`,
        url: storeUrl,
      },
      {
        text: `🔕 Mute Alert`,
        callback_data: `rdr_mute:${app.id}:${newVersion}`,
      },
    ],
  ];

  let sent = false;
  const photoUrl = app.icon_url;

  if (photoUrl && (photoUrl.startsWith("http://") || photoUrl.startsWith("https://"))) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          photo: photoUrl,
          caption: alertText.slice(0, 1024),
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: inlineKeyboard },
        }),
      });
      const data = await res.json();
      sent = data.ok;
    } catch {
      // Fallback to sendMessage
    }
  }

  if (!sent) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          text: alertText,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: inlineKeyboard },
        }),
      });
      const data = await res.json();
      sent = data.ok;
    } catch (err) {
      console.error("sendRadarAlertToAdmin error:", err);
    }
  }

  return sent;
}

/**
 * Scans all applications for updates on Google Play Store
 */
export async function checkPlayStoreUpdates(options?: {
  limit?: number;
  offset?: number;
  notifyTelegram?: boolean;
}): Promise<{
  checked: number;
  totalApps: number;
  nextOffset: number | null;
  updatesFound: number;
  updates: RadarAppUpdate[];
}> {
  const supabase = getDbClient();
  if (!supabase) {
    return { checked: 0, totalApps: 0, nextOffset: null, updatesFound: 0, updates: [] };
  }

  const settings = await getSiteSettings();
  const botToken = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
  const adminChatId = settings.telegramAdminChatId
    ? parseInt(settings.telegramAdminChatId, 10)
    : 1343548529;

  const shouldNotify = options?.notifyTelegram !== false && !!botToken && !!adminChatId;

  // 1. Fetch apps with package_name in deterministic order
  const { data: apps, error } = await supabase
    .from("applications")
    .select(`
      id,
      name,
      slug,
      package_name,
      icon_url,
      versions:application_versions(
        id,
        version_name,
        version_code,
        file_size,
        is_latest,
        created_at
      )
    `)
    .not("package_name", "is", null)
    .order("created_at", { ascending: true });

  if (error || !apps || apps.length === 0) {
    return { checked: 0, totalApps: 0, nextOffset: null, updatesFound: 0, updates: [] };
  }

  const validApps = apps.filter((app: any) => {
    const pkg = app.package_name;
    return (
      pkg &&
      pkg.includes(".") &&
      !pkg.startsWith("com.awt") &&
      pkg.length > 4
    );
  });

  const gplay = await getGPlay();
  const currentState = await getRadarState();
  const currentUpdates = { ...currentState.updates };

  const totalApps = validApps.length;
  const scanLimit = options?.limit || totalApps;

  let targetApps: any[] = [];
  let nextOffset: number | null = null;
  let nextCursor = currentState.scanCursor || 0;

  if (typeof options?.offset === "number") {
    // Explicit chunked scan (used by manual "Scan Radar" to scan all apps without timing out)
    const start = Math.max(0, options.offset);
    targetApps = validApps.slice(start, start + scanLimit);
    nextOffset = start + targetApps.length < totalApps ? start + targetApps.length : null;
  } else if (options?.limit && options.limit < totalApps) {
    // Auto-scan rotation: advance scanCursor across all apps so every app is scanned over time
    const start = (currentState.scanCursor || 0) % totalApps;
    targetApps = validApps.slice(start, start + scanLimit);
    if (targetApps.length < scanLimit && totalApps > targetApps.length) {
      targetApps = targetApps.concat(validApps.slice(0, scanLimit - targetApps.length));
    }
    nextCursor = (start + targetApps.length) % totalApps;
  } else {
    targetApps = validApps;
  }

  // Fetch active workflow status so apps already being modded are respected
  const { data: engineDoc } = await supabase
    .from("site_settings")
    .select("setting_value")
    .eq("setting_key", "radar_engine_full_state")
    .maybeSingle();

  const engineApps = (engineDoc?.setting_value?.apps || []) as any[];
  const inPipelineMap = new Map<string, string>();
  for (const ea of engineApps) {
    if (ea.workflow_status && ea.workflow_status !== "UPDATE_DETECTED") {
      if (ea.package_name) inPipelineMap.set(ea.package_name.toLowerCase(), ea.workflow_status);
      if (ea.id) inPipelineMap.set(ea.id.toLowerCase(), ea.workflow_status);
      const raw = (ea.id || "").replace(/^radar-/, "");
      if (raw) inPipelineMap.set(raw.toLowerCase(), ea.workflow_status);
    }
  }

  const detectedUpdates: RadarAppUpdate[] = [];

  // 2. Iterate in fast parallel batches of 12 for high speed & low latency
  const batchSize = 12;
  for (let i = 0; i < targetApps.length; i += batchSize) {
    const batch = targetApps.slice(i, i + batchSize);

    await Promise.all(
      batch.map(async (app: any) => {
        try {
          const fetched = await fetchPlayStoreDetail(gplay, app.package_name, "us");
          if (!fetched?.detail) return;
          const { detail, country } = fetched;

          const playStoreVer = await resolvePlayStoreVersion(gplay, app.package_name, detail, country);
          if (!playStoreVer) return;
          const verList = Array.isArray(app.versions)
            ? app.versions
            : Array.isArray(app.latest_version)
            ? app.latest_version
            : app.latest_version
            ? [app.latest_version]
            : [];

          // Identify true latest version on website (is_latest, highest versionCode, or newest)
          const verObj =
            verList.find((v: any) => v.is_latest) ||
            [...verList].sort((a: any, b: any) => {
              if (b.version_code && a.version_code && b.version_code !== a.version_code) {
                return b.version_code - a.version_code;
              }
              return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
            })[0];

          const currentModVer = verObj?.version_name || "v1.0.0";

          if (isNewerVersion(playStoreVer, currentModVer)) {
            const existingUpdate = currentUpdates[app.id];

            const pipelineStatus =
              inPipelineMap.get(app.package_name.toLowerCase()) ||
              inPipelineMap.get(app.id.toLowerCase()) ||
              existingUpdate?.workflowStatus;

            const isMutedNow =
              !!existingUpdate?.isMuted ||
              (!!pipelineStatus && pipelineStatus !== "UPDATE_DETECTED");

            const updateInfo: RadarAppUpdate = {
              appId: app.id,
              appName: app.name,
              slug: app.slug,
              packageName: app.package_name,
              iconUrl: app.icon_url || detail.icon || existingUpdate?.iconUrl || "",
              currentModVersion: currentModVer,
              playStoreVersion: playStoreVer,
              changelog: decodeHtmlEntities(detail.recentChanges || ""),
              detectedAt: new Date().toISOString(),
              lastNotifiedAt: existingUpdate?.lastNotifiedAt,
              lastNotifiedVersion: existingUpdate?.lastNotifiedVersion,
              isMuted: isMutedNow,
              workflowStatus: pipelineStatus || "UPDATE_DETECTED",
            };

            currentUpdates[app.id] = updateInfo;
            if (!isMutedNow) {
              detectedUpdates.push(updateInfo);
            }

            // Notify Admin via Telegram Bot if not muted and not already in modding pipeline
            if (
              shouldNotify &&
              !isMutedNow &&
              existingUpdate?.lastNotifiedVersion !== playStoreVer
            ) {
              const notified = await sendRadarAlertToAdmin({
                app,
                currentVersion: currentModVer,
                newVersion: playStoreVer,
                changelog: detail.recentChanges,
                adminChatId,
                botToken: botToken!,
              });

              if (notified) {
                updateInfo.lastNotifiedAt = new Date().toISOString();
                updateInfo.lastNotifiedVersion = playStoreVer;
              }
            }
          } else {
            // App is up to date, clear any active update
            if (currentUpdates[app.id]) {
              delete currentUpdates[app.id];
            }
          }
        } catch {
          // Ignore individual app lookup errors (e.g. geo-restricted apps)
        }
      })
    );

    // Progressive save every 2 batches so progress and timestamps are never lost
    if ((i / batchSize) % 2 === 0 || i + batchSize >= targetApps.length) {
      await saveRadarState({
        lastScanAt: new Date().toISOString(),
        totalChecked: Math.min(i + batch.length, targetApps.length),
        updatesCount: Object.keys(currentUpdates).length,
        scanCursor: nextCursor,
        updates: currentUpdates,
      }).catch(() => {});
    }

    // Minor delay between batches to respect Google Play rate limits
    if (i + batchSize < targetApps.length) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  const newState: RadarState = {
    lastScanAt: new Date().toISOString(),
    totalChecked: targetApps.length,
    updatesCount: Object.keys(currentUpdates).length,
    scanCursor: nextCursor,
    updates: currentUpdates,
  };

  await saveRadarState(newState);

  return {
    checked: targetApps.length,
    totalApps,
    nextOffset,
    updatesFound: detectedUpdates.length,
    updates: detectedUpdates,
  };
}
