import { getDbClient, getSiteSettings, getAdminAppsList } from "./db";
import { evaluateUpdateUrgency } from "./radar-urgency";
import { isNewerVersion, compareVersions, isPlaceholderVersion } from "./version-comparator";
import { revalidatePath, revalidateTag, unstable_cache } from "next/cache";
import {
  getRadarState,
  saveRadarState,
  resolvePlayStoreVersion,
  fetchPlayStoreDetail,
  decodeHtmlEntities,
} from "./playstore-radar";

export type RadarWorkflowStatus =
  | "UPDATE_DETECTED"
  | "MODDING_STARTED"
  | "MODDED_COMPLETED"
  | "READY_TO_PUBLISH"
  | "MOD_RELEASED";

export type RadarPriority = "Low" | "Medium" | "High" | "Critical";

export interface RadarTrackedApp {
  id: string;
  package_name: string;
  app_name: string;
  slug?: string;
  play_store_url: string;
  icon_url?: string;
  developer?: string;
  category?: string;
  current_play_store_version: string;
  last_detected_version?: string;
  is_active_tracking: boolean;
  is_urgent?: boolean;
  urgent_reason?: string;
  workflow_status: RadarWorkflowStatus;
  last_scanned_at: string;
  last_detected_at?: string;
  created_at: string;
  updated_at: string;
  // Dynamic relations
  current_cycle?: RadarModdingCycle;
  latest_remarks?: RadarRemark[];
}

export interface RadarModdingCycle {
  id: string;
  radar_app_id: string;
  cycle_number: number;
  target_play_store_version: string;
  mod_version?: string;
  workflow_status: RadarWorkflowStatus;
  priority: RadarPriority;
  assigned_modder: string;
  modding_started_at?: string;
  modded_completed_at?: string;
  ready_to_publish_at?: string;
  released_at?: string;
  download_url?: string;
  changelog?: string;
  testing_requirements?: string;
  internal_instructions?: string;
  created_at: string;
  updated_at: string;
}

export interface RadarRemark {
  id: string;
  radar_app_id: string;
  cycle_id?: string;
  admin_name: string;
  remarks: string;
  internal_instructions?: string;
  required_modifications?: string;
  known_issues?: string;
  testing_requirements?: string;
  created_at: string;
  updated_at: string;
}

export interface RadarActivityLog {
  id: string;
  radar_app_id: string;
  app_name: string;
  action: string;
  from_status?: RadarWorkflowStatus;
  to_status?: RadarWorkflowStatus;
  performed_by: string;
  notes?: string;
  created_at: string;
}

export interface RadarRelease {
  id: string;
  radar_app_id: string;
  cycle_id?: string;
  app_name: string;
  package_name: string;
  icon_url?: string;
  original_play_store_version: string;
  released_mod_version: string;
  download_url: string;
  changelog?: string;
  release_remarks?: string;
  released_by: string;
  released_at: string;
  created_at: string;
}

export interface RadarScannerLog {
  id: string;
  trigger_type: "cron" | "manual" | "webhook";
  scanned_count: number;
  updates_detected: number;
  errors_count: number;
  details?: any;
  error_summary?: string;
  executed_at: string;
}

export interface RadarDashboardStats {
  totalTracked: number;
  activeRadar: number;
  newUpdatesDetected: number;
  moddingStarted: number;
  moddedCompleted: number;
  readyToPublish: number;
  totalReleasedMods: number;
  lastScannerRun?: string;
  scannerErrors: number;
}

const STORAGE_KEY = "radar_engine_full_state";

interface RadarInMemoryState {
  apps: RadarTrackedApp[];
  cycles: RadarModdingCycle[];
  remarks: RadarRemark[];
  activities: RadarActivityLog[];
  releases: RadarRelease[];
  scannerLogs: RadarScannerLog[];
}

let inMemoryState: RadarInMemoryState = {
  apps: [],
  cycles: [],
  remarks: [],
  activities: [],
  releases: [],
  scannerLogs: [],
};

let hasInitialized = false;

// Serialize read-modify-write operations so rapid concurrent clicks (e.g. Start Modding on many apps)
// never overwrite each other's changes in radar_engine_full_state or playstore_radar_state.
let stateMutationQueue: Promise<any> = Promise.resolve();
function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = stateMutationQueue.then(fn, fn);
  stateMutationQueue = next.catch(() => {});
  return next;
}

let radarStateMutationQueue: Promise<any> = Promise.resolve();
function withRadarStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = radarStateMutationQueue.then(fn, fn);
  radarStateMutationQueue = next.catch(() => {});
  return next;
}

// Dynamic import helper for Google Play scraper
async function getGPlay() {
  const mod = await import("google-play-scraper");
  return (mod as any).default || mod;
}

let lastLoadedAt = 0;
let inflightLoadState: Promise<RadarInMemoryState> | null = null;

/**
 * Ensures state is loaded from Supabase tables or JSON setting document,
 * and automatically synchronizes all detected Play Store updates.
 */
async function loadState(options?: { skipReconcile?: boolean; repairPlaceholders?: boolean }): Promise<RadarInMemoryState> {
  const supabase = getDbClient();
  if (!supabase) return inMemoryState;

  const nowMs = Date.now();
  if (hasInitialized && nowMs - lastLoadedAt < 15000) {
    return inMemoryState;
  }

  if (inflightLoadState) {
    return inflightLoadState;
  }

  inflightLoadState = (async () => {
    let radarSettingValue: any = null;
    try {
      // 1. Primary: Read radar_engine_full_state (and playstore_radar_state only when reconciling)
      const keysToFetch = options?.skipReconcile
        ? [STORAGE_KEY]
        : [STORAGE_KEY, "playstore_radar_state"];
      const fetchRadarSettings = unstable_cache(
        async (keys: string[]) => {
          const { data } = await supabase
            .from("site_settings")
            .select("setting_key, setting_value")
            .in("setting_key", keys);
          return data || [];
        },
        ["radar-engine-settings"],
        { revalidate: 30, tags: ["radar-state"] }
      );
      const settingsRows = await fetchRadarSettings(keysToFetch);

      const docData = (settingsRows || []).find((r: any) => r.setting_key === STORAGE_KEY);
      const radarRow = (settingsRows || []).find((r: any) => r.setting_key === "playstore_radar_state");
      radarSettingValue = radarRow?.setting_value ?? null;

      if (docData?.setting_value) {
        const parsed =
          typeof docData.setting_value === "string"
            ? JSON.parse(docData.setting_value)
            : docData.setting_value;
        if (parsed && Array.isArray(parsed.apps)) {
          inMemoryState = {
            apps: parsed.apps || [],
            cycles: parsed.cycles || [],
            remarks: parsed.remarks || [],
            activities: parsed.activities || [],
            releases: parsed.releases || [],
            scannerLogs: parsed.scannerLogs || [],
          };
          hasInitialized = true;
        }
      }

      // 2. Fallback: Try reading from dedicated Supabase tables if JSON document is empty
      if (!hasInitialized || inMemoryState.apps.length === 0) {
        const { data: appsData, error: appsErr } = await supabase
          .from("radar_tracked_apps")
          .select("*")
          .order("created_at", { ascending: false });

        if (!appsErr && appsData && appsData.length > 0) {
          const [cyclesRes, remarksRes, actsRes, relRes, logsRes] = await Promise.all([
            supabase.from("radar_modding_cycles").select("*").order("created_at", { ascending: false }),
            supabase.from("radar_remarks").select("*").order("created_at", { ascending: false }),
            supabase.from("radar_activity_logs").select("*").order("created_at", { ascending: false }).limit(100),
            supabase.from("radar_releases").select("*").order("released_at", { ascending: false }),
            supabase.from("radar_scanner_logs").select("*").order("executed_at", { ascending: false }).limit(50),
          ]);

          inMemoryState = {
            apps: appsData,
            cycles: cyclesRes.data || [],
            remarks: remarksRes.data || [],
            activities: actsRes.data || [],
            releases: relRes.data || [],
            scannerLogs: logsRes.data || [],
          };
          hasInitialized = true;
        }
      }
    } catch (err) {
      console.warn("loadState read error:", err);
    }

    // Auto-seed initial tracked applications from existing catalog if empty
    if (!hasInitialized || inMemoryState.apps.length === 0) {
      await autoSeedFromCatalog();
    }

    if (options?.skipReconcile) {
      lastLoadedAt = Date.now();
      return inMemoryState;
    }

    // 3. Synchronize all detected updates from playstore_radar_state into radar tracking
    try {
      const radarSetting = radarSettingValue ? { setting_value: radarSettingValue } : null;

      if (radarSetting?.setting_value?.updates) {
      const updatesMap: Record<string, any> = radarSetting.setting_value.updates;
      let didChange = false;
      const now = new Date().toISOString();

      for (const [appId, update] of Object.entries(updatesMap)) {
        if (!update || !update.packageName) continue;
        const rawId = appId.replace(/^radar-/, "");
        const rawPlay = String(update.playStoreVersion || "").trim();
        const playVer = isPlaceholderVersion(rawPlay)
          ? "1.0.0"
          : rawPlay.replace(/^v+(?=\d)/i, "");
        const rawSite = String(update.currentModVersion || "").trim();
        const siteVer = isPlaceholderVersion(rawSite)
          ? ""
          : rawSite.replace(/^v+(?=\d)/i, "");

        // Find existing app in inMemoryState
        let existingApp = inMemoryState.apps.find((a) => {
          const aId = (a.id || "").toLowerCase();
          const aRawId = aId.replace(/^radar-/, "");
          const pkg = (a.package_name || "").toLowerCase();
          const slug = (a.slug || "").toLowerCase();
          return (
            aId === appId.toLowerCase() ||
            aId === `radar-${rawId.toLowerCase()}` ||
            aRawId === rawId.toLowerCase() ||
            pkg === update.packageName.toLowerCase() ||
            (update.slug && slug === update.slug.toLowerCase())
          );
        });

        if (existingApp) {
          if (update.icon_url && !existingApp.icon_url) {
            existingApp.icon_url = update.icon_url;
            didChange = true;
          }
          if (
            !isPlaceholderVersion(playVer) &&
            (existingApp.current_play_store_version !== playVer ||
              (siteVer && existingApp.last_detected_version !== siteVer))
          ) {
            existingApp.current_play_store_version = playVer;
            if (siteVer) existingApp.last_detected_version = siteVer;
            didChange = true;
          }
          // Synchronize workflow status from playstore_radar_state, but NEVER downgrade an app
          // that is already in the active modding queue back to UPDATE_DETECTED.
          const isAlreadyInQueue =
            existingApp.workflow_status === "MODDING_STARTED" ||
            existingApp.workflow_status === "MODDED_COMPLETED" ||
            existingApp.workflow_status === "READY_TO_PUBLISH";
          if (
            update.workflowStatus &&
            existingApp.workflow_status !== update.workflowStatus &&
            !(isAlreadyInQueue && update.workflowStatus === "UPDATE_DETECTED")
          ) {
            existingApp.workflow_status = update.workflowStatus;
            didChange = true;
          }
          const matchingCycle = inMemoryState.cycles.find(
            (c) => c.radar_app_id === existingApp?.id
          );
          if (matchingCycle) {
            if (
              update.workflowStatus &&
              matchingCycle.workflow_status !== update.workflowStatus &&
              !(isAlreadyInQueue && update.workflowStatus === "UPDATE_DETECTED")
            ) {
              matchingCycle.workflow_status = update.workflowStatus;
              didChange = true;
            }
            if (!isPlaceholderVersion(playVer) && matchingCycle.target_play_store_version !== playVer) {
              matchingCycle.target_play_store_version = playVer;
              matchingCycle.mod_version = `${playVer} VIP Mod`;
              didChange = true;
            }
            if (update.changelog && matchingCycle.changelog !== update.changelog) {
              matchingCycle.changelog = update.changelog;
              didChange = true;
            }
          }
        } else {
          // Add this detected app into active tracking so it resolves everywhere
          const newAppId = `radar-${rawId}`;
          const newCycleId = `cycle-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
          const initialStatus = update.workflowStatus || "UPDATE_DETECTED";
          const newApp: RadarTrackedApp = {
            id: newAppId,
            package_name: update.packageName.trim(),
            app_name: update.appName || "Application",
            slug: update.slug,
            play_store_url: `https://play.google.com/store/apps/details?id=${update.packageName.trim()}`,
            icon_url: update.icon_url,
            developer: update.developer || "Aadith C V",
            category: "Tools",
            current_play_store_version: playVer,
            last_detected_version: siteVer || playVer,
            is_active_tracking: true,
            workflow_status: initialStatus,
            last_scanned_at: update.detectedAt || now,
            last_detected_at: update.detectedAt || now,
            created_at: now,
            updated_at: now,
          };

          const newCycle: RadarModdingCycle = {
            id: newCycleId,
            radar_app_id: newAppId,
            cycle_number: 1,
            target_play_store_version: playVer,
            mod_version: `${playVer} VIP Mod`,
            workflow_status: initialStatus,
            priority: "Medium",
            assigned_modder: "Aadith C V",
            changelog: update.changelog,
            created_at: now,
            updated_at: now,
          };

          inMemoryState.apps.unshift(newApp);
          inMemoryState.cycles.unshift(newCycle);
          didChange = true;
        }
      }

      // Ensure apps with no newer version on Play Store (Play == Site) are marked MOD_RELEASED (up to date),
      // so they do not falsely inflate the "Action Required" updates queue.
      inMemoryState.apps.forEach((app) => {
        const hasNewer = isNewerVersion(
          app.current_play_store_version || "1.0.0",
          app.last_detected_version || "1.0.0"
        );
        if (!hasNewer && app.workflow_status === "UPDATE_DETECTED") {
          app.workflow_status = "MOD_RELEASED";
          didChange = true;
        }
      });

      // Synchronize cycle status with app status (O(N) lookup)
      const appsById = new Map(inMemoryState.apps.map((a) => [a.id, a]));
      (inMemoryState.cycles || []).forEach((c) => {
        const matchingApp = appsById.get(c.radar_app_id);
        if (matchingApp && c.workflow_status !== matchingApp.workflow_status) {
          c.workflow_status = matchingApp.workflow_status;
          didChange = true;
        }
      });

      if (didChange) {
        await persistState(inMemoryState);
      }
    }

    // 4. Auto-repair any apps stuck with placeholder version ("1.0.0" / "1.0" / "Latest" / "VARY" / empty)
    // Only run during explicit radar scans (not on read-only admin page renders) to avoid Play Store network latency.
    const placeholderApps = options?.repairPlaceholders
      ? inMemoryState.apps.filter((a) => isPlaceholderVersion(a.current_play_store_version))
      : [];
    if (placeholderApps.length > 0 && supabase) {
      let repaired = false;
      const { data: catalogRows } = await supabase
        .from("applications")
        .select(
          "id, package_name, slug, versions:application_versions(id, version_name, version_code, is_latest, created_at)"
        );

      const byId = new Map<string, any>();
      const byPkg = new Map<string, any>();
      for (const row of catalogRows || []) {
        if (row?.id) byId.set(String(row.id).toLowerCase(), row);
        if (row?.package_name) byPkg.set(String(row.package_name).trim().toLowerCase(), row);
      }

      const stillUnresolved: Array<{ app: RadarTrackedApp; matchedRow: any }> = [];

      for (const app of placeholderApps) {
        const rawId = (app.id || "").replace(/^radar-/i, "").toLowerCase();
        const pkgKey = (app.package_name || "").trim().toLowerCase();
        const matchedRow = byId.get(rawId) || (pkgKey ? byPkg.get(pkgKey) : undefined);
        let resolvedVer = pickLatestVersionName(matchedRow?.versions);

        if (!resolvedVer || isPlaceholderVersion(resolvedVer)) {
          const latestRem = (inMemoryState.remarks || []).find(
            (r) => r.radar_app_id === app.id && r.remarks
          );
          const m = latestRem?.remarks?.match(/version:\s*v?([0-9][^\s,)]*)/i);
          if (m?.[1] && !isPlaceholderVersion(m[1])) {
            resolvedVer = m[1].replace(/^v+/i, "").trim();
          }
        }

        if (resolvedVer && !isPlaceholderVersion(resolvedVer)) {
          app.current_play_store_version = resolvedVer;
          if (isPlaceholderVersion(app.last_detected_version)) {
            app.last_detected_version = resolvedVer;
          }
          for (const c of inMemoryState.cycles || []) {
            if (c.radar_app_id === app.id && isPlaceholderVersion(c.target_play_store_version)) {
              c.target_play_store_version = resolvedVer;
              c.mod_version = `${resolvedVer} VIP Mod`;
            }
          }
          repaired = true;
        } else if (app.package_name) {
          stillUnresolved.push({ app, matchedRow });
        }
      }

      // If catalog itself stored a placeholder like "vLatest", resolve real version from Play Store
      if (stillUnresolved.length > 0) {
        try {
          const gplay = await getGPlay();
          const batch = stillUnresolved.slice(0, 8);
          await Promise.all(
            batch.map(async ({ app, matchedRow }) => {
              try {
                const fetched = await fetchPlayStoreDetail(gplay, app.package_name, "us");
                if (!fetched?.detail) return;
                const resolved = await resolvePlayStoreVersion(gplay, app.package_name, fetched.detail, fetched.country);
                const cleanVer = resolved ? resolved.replace(/^v+/i, "").trim() : "";
                if (!cleanVer || isPlaceholderVersion(cleanVer)) return;

                app.current_play_store_version = cleanVer;
                if (isPlaceholderVersion(app.last_detected_version)) {
                  app.last_detected_version = cleanVer;
                }
                for (const c of inMemoryState.cycles || []) {
                  if (c.radar_app_id === app.id && isPlaceholderVersion(c.target_play_store_version)) {
                    c.target_play_store_version = cleanVer;
                    c.mod_version = `${cleanVer} VIP Mod`;
                  }
                }
                repaired = true;

                // Also repair the placeholder application_versions row so the site & patcher agree
                const versions = Array.isArray(matchedRow?.versions) ? matchedRow.versions : [];
                const targetVerRow =
                  versions.find((v: any) => v?.is_latest && isPlaceholderVersion(v?.version_name)) ||
                  versions.find((v: any) => isPlaceholderVersion(v?.version_name));
                if (targetVerRow?.id) {
                  await supabase
                    .from("application_versions")
                    .update({ version_name: `v${cleanVer}` })
                    .eq("id", targetVerRow.id);
                }
              } catch {
                // ignore single app failure
              }
            })
          );
        } catch {
          // ignore scraper failure
        }
      }

      if (repaired) {
        await persistState(inMemoryState);
      }
    }
  } catch (err) {
    console.warn("playstore_radar_state sync error:", err);
  }

  lastLoadedAt = Date.now();
  return inMemoryState;
  })().finally(() => {
    inflightLoadState = null;
  });

  return inflightLoadState;
}

function pickLatestVersionName(versions?: any[] | null): string | null {
  if (!Array.isArray(versions) || versions.length === 0) return null;
  const sorted = [...versions].sort((a, b) => {
    const aLatest = a?.is_latest ? 1 : 0;
    const bLatest = b?.is_latest ? 1 : 0;
    if (bLatest !== aLatest) return bLatest - aLatest;
    const aCode = Number(a?.version_code || 0);
    const bCode = Number(b?.version_code || 0);
    if (bCode !== aCode) return bCode - aCode;
    return new Date(b?.created_at || 0).getTime() - new Date(a?.created_at || 0).getTime();
  });
  const nonPlaceholder = sorted.find((v) => !isPlaceholderVersion(v?.version_name));
  const picked = nonPlaceholder || sorted[0];
  const raw = String(picked?.version_name || "").replace(/^v+/i, "").trim();
  return raw || null;
}

/**
 * Persists changes safely to both Supabase tables and fallback JSON document
 */
async function persistState(state: RadarInMemoryState) {
  inMemoryState = state;
  lastLoadedAt = Date.now();
  const supabase = getDbClient();
  if (!supabase) return;

  try {
    // Always backup to site_settings JSON document for instant zero-migration resilience
    await supabase.from("site_settings").upsert(
      {
        setting_key: STORAGE_KEY,
        setting_value: state,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "setting_key" }
    );
  } catch { }

  try {
    revalidateTag("radar-state");
    revalidatePath("/admin");
    revalidatePath("/admin/radar");
    revalidatePath("/admin/radar/apps");
    revalidatePath("/admin/radar/queue");
    revalidatePath("/admin/radar/releases");
  } catch { }
}

/**
 * Automatically seeds radar tracking from published applications in the existing website catalog
 */
async function autoSeedFromCatalog() {
  const supabase = getDbClient();
  if (!supabase) return;

  try {
    const { data: catalogApps } = await supabase
      .from("applications")
      .select(`
        id, name, package_name, slug, icon_url, developer,
        category:categories(name),
        versions:application_versions(version_name, version_code, is_latest, created_at)
      `)
      .not("package_name", "is", null)
      .limit(30);

    // Check if playstore_radar_state has real detected version updates
    let realRadarUpdates: Record<string, any> = {};
    const { data: radarSetting } = await supabase
      .from("site_settings")
      .select("setting_value")
      .eq("setting_key", "playstore_radar_state")
      .maybeSingle();

    if (radarSetting?.setting_value?.updates) {
      realRadarUpdates = radarSetting.setting_value.updates;
    }

    if (catalogApps && catalogApps.length > 0) {
      const now = new Date().toISOString();
      const initialApps: RadarTrackedApp[] = [];
      const initialCycles: RadarModdingCycle[] = [];

      catalogApps.forEach((c: any, index: number) => {
        if (!c.package_name || c.package_name.trim().length === 0) return;
        const appId = `radar-${c.id || index + 1}`;
        const cycleId = `cycle-${Date.now()}-${index}`;
        const ver = pickLatestVersionName(c.versions) || "1.0.0";

        // Match real Play Store updates if already detected by the background radar
        const realUpdate =
          realRadarUpdates[c.id] ||
          Object.values(realRadarUpdates).find(
            (u: any) => u.packageName === c.package_name.trim()
          );

        const playStoreVer = realUpdate?.playStoreVersion || ver;
        const currentModVer = realUpdate?.currentModVersion || ver;

        // Every tracked application strictly begins at UPDATE_DETECTED
        const status: RadarWorkflowStatus = "UPDATE_DETECTED";

        initialApps.push({
          id: appId,
          package_name: c.package_name.trim(),
          app_name: c.name,
          play_store_url: `https://play.google.com/store/apps/details?id=${c.package_name.trim()}`,
          icon_url: c.icon_url,
          developer: c.developer || "Aadith C V",
          category: c.category?.name || "Tools",
          current_play_store_version: playStoreVer,
          last_detected_version: currentModVer,
          is_active_tracking: true,
          workflow_status: status,
          last_scanned_at: realUpdate?.detectedAt || now,
          last_detected_at: realUpdate?.detectedAt || now,
          created_at: now,
          updated_at: now,
        });

        initialCycles.push({
          id: cycleId,
          radar_app_id: appId,
          cycle_number: 1,
          target_play_store_version: playStoreVer,
          mod_version: `${currentModVer} VIP Mod`,
          workflow_status: status,
          priority: "Medium",
          assigned_modder: "Aadith C V",
          download_url: `https://www.awtmods.in/apps/${c.slug}.html`,
          changelog: realUpdate?.changelog,
          created_at: now,
          updated_at: now,
        });
      });

      inMemoryState.apps = initialApps;
      inMemoryState.cycles = initialCycles;
      hasInitialized = true;
      await persistState(inMemoryState);
    }
  } catch (err) {
    console.warn("autoSeedFromCatalog error:", err);
  }
}

// ==============================================================================
// 1. DASHBOARD & STATISTICS ENGINE
// ==============================================================================

export async function getRadarDashboardStats(): Promise<RadarDashboardStats> {
  const state = await loadState();

  const totalTracked = state.apps.length;
  // Active Radar = Tracked apps that are NOT released yet (Workflow active)
  const activeRadar = state.apps.filter(
    (a) => a.is_active_tracking && a.workflow_status !== "MOD_RELEASED"
  ).length;

  const newUpdatesDetected = state.apps.filter(
    (a) => a.workflow_status === "UPDATE_DETECTED"
  ).length;

  const moddingStarted = state.apps.filter(
    (a) => a.workflow_status === "MODDING_STARTED"
  ).length;

  const moddedCompleted = state.apps.filter(
    (a) => a.workflow_status === "MODDED_COMPLETED"
  ).length;

  const readyToPublish = state.apps.filter(
    (a) => a.workflow_status === "READY_TO_PUBLISH"
  ).length;

  const totalReleasedMods = state.releases.length;

  const lastScannerLog = state.scannerLogs[0];
  const lastScannerRun = lastScannerLog?.executed_at;
  const scannerErrors = state.scannerLogs.reduce((acc, l) => acc + (l.errors_count || 0), 0);

  return {
    totalTracked,
    activeRadar,
    newUpdatesDetected,
    moddingStarted,
    moddedCompleted,
    readyToPublish,
    totalReleasedMods,
    lastScannerRun,
    scannerErrors,
  };
}

// ==============================================================================
// 2. APPLICATION MANAGEMENT & LISTING
// ==============================================================================

export async function getRadarTrackedApps(params?: {
  search?: string;
  status?: string;
  activeOnly?: boolean;
  limit?: number;
}): Promise<RadarTrackedApp[]> {
  const state = await loadState();
  let list = [...state.apps];

  if (params?.activeOnly) {
    // Mandatory Rule: Active Radar should only display applications that are not MOD_RELEASED
    list = list.filter((a) => a.is_active_tracking && a.workflow_status !== "MOD_RELEASED");
  }

  if (params?.status && params.status !== "ALL") {
    list = list.filter((a) => a.workflow_status === params.status);
  }

  if (params?.search) {
    const q = params.search.toLowerCase().trim();
    list = list.filter(
      (a) =>
        a.app_name.toLowerCase().includes(q) ||
        a.package_name.toLowerCase().includes(q) ||
        (a.developer && a.developer.toLowerCase().includes(q))
    );
  }

  // Attach current modding cycle and latest remark
  // Also backfill any missing icon_url from the main applications table
  const missingIcons = list.filter((a) => !a.icon_url);
  let iconByPkg = new Map<string, string>();
  let iconById = new Map<string, string>();
  if (missingIcons.length > 0) {
    try {
      const supabase = getDbClient();
      if (supabase) {
        const { data: appIcons } = await supabase
          .from("applications")
          .select("id, package_name, icon_url")
          .not("icon_url", "is", null);
        for (const row of appIcons || []) {
          if (row.icon_url) {
            if (row.id) iconById.set(String(row.id).toLowerCase(), row.icon_url);
            if (row.package_name) iconByPkg.set(String(row.package_name).toLowerCase(), row.icon_url);
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Lookup featured/trending status from cached admin apps list for automatic urgency detection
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

  const enriched = list.map((app) => {
    const current_cycle = state.cycles.find(
      (c) => c.radar_app_id === app.id && c.workflow_status === app.workflow_status
    ) || state.cycles.filter((c) => c.radar_app_id === app.id)[0];

    const latest_remarks = state.remarks.filter((r) => r.radar_app_id === app.id);
    const rawId = (app.id || "").replace(/^radar-/, "").toLowerCase();
    const resolvedIcon =
      app.icon_url ||
      iconById.get(rawId) ||
      (app.package_name ? iconByPkg.get(app.package_name.toLowerCase()) : undefined);

    const flags =
      featuredById.get(rawId) ||
      (app.package_name ? featuredByPkg.get(app.package_name.trim().toLowerCase()) : undefined);

    const urgency = evaluateUpdateUrgency({
      explicitIsUrgent: app.is_urgent,
      priority: current_cycle?.priority,
      currentModVersion: app.last_detected_version,
      playStoreVersion: app.current_play_store_version,
      isFeatured: flags?.isFeatured,
      isTrending: flags?.isTrending,
      workflowStatus: app.workflow_status,
      detectedAt: app.last_detected_at,
    });

    return {
      ...app,
      icon_url: resolvedIcon,
      is_urgent: urgency.isUrgent,
      urgent_reason: urgency.reason,
      current_cycle,
      latest_remarks,
    };
  });

  if (params?.limit) {
    return enriched.slice(0, params.limit);
  }

  return enriched;
}

/**
 * Resilient resolver: finds app in radar state by id, package name, or slug,
 * or auto-seeds from Supabase catalog if not tracked yet.
 */
export async function findRadarApp(
  state: RadarInMemoryState,
  identifier: string
): Promise<RadarTrackedApp | null> {
  if (!identifier) return null;
  const cleanId = (identifier || "").trim().toLowerCase();
  const rawId = cleanId.replace(/^radar-/, "");

  // 1. Search existing apps in memory state
  let app = state.apps.find((a) => {
    const aId = (a.id || "").toLowerCase();
    const aRawId = aId.replace(/^radar-/, "");
    const pkg = (a.package_name || "").toLowerCase();
    const slug = (a.slug || "").toLowerCase();

    return (
      aId === cleanId ||
      aId === `radar-${cleanId}` ||
      `radar-${aId}` === cleanId ||
      aRawId === rawId ||
      pkg === cleanId ||
      pkg === rawId ||
      slug === cleanId ||
      slug === rawId ||
      (aRawId.includes(rawId) && rawId.length > 8) ||
      (rawId.includes(aRawId) && aRawId.length > 8)
    );
  }) || null;

  // 2. If not found in memory, query Supabase catalog directly
  if (!app) {
    const supabase = getDbClient();
    if (supabase) {
      try {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawId);
        let query = supabase
          .from("applications")
          .select(`
            id, name, package_name, slug, icon_url, developer,
            category:categories(name),
            versions:application_versions(version_name, version_code, is_latest, created_at)
          `);

        if (isUuid) {
          query = query.or(`id.eq.${rawId},package_name.eq.${rawId},slug.eq.${rawId}`);
        } else {
          query = query.or(`package_name.eq.${rawId},slug.eq.${rawId}`);
        }

        const { data: dbApp } = await query.maybeSingle();

        if (dbApp && dbApp.package_name) {
          const now = new Date().toISOString();
          const ver = pickLatestVersionName(dbApp.versions) || "1.0.0";
          const newAppId = `radar-${dbApp.id}`;
          const newCycleId = `cycle-${Date.now()}`;

          let playStoreVer = ver;
          let siteModVer = ver;
          let changelogText = "";

          const { data: radarSetting } = await supabase
            .from("site_settings")
            .select("setting_value")
            .eq("setting_key", "playstore_radar_state")
            .maybeSingle();

          if (radarSetting?.setting_value?.updates) {
            const updates = radarSetting.setting_value.updates;
            const update =
              updates[dbApp.id] ||
              Object.values(updates).find(
                (u: any) => u.packageName === dbApp.package_name.trim() || u.slug === dbApp.slug
              );
            if (update && update.playStoreVersion) {
              playStoreVer = update.playStoreVersion.replace(/^v+/i, "");
              siteModVer = (update.currentModVersion || ver).replace(/^v+/i, "");
              changelogText = update.changelog || "";
            }
          }

          app = {
            id: newAppId,
            package_name: dbApp.package_name.trim(),
            app_name: dbApp.name,
            slug: dbApp.slug,
            play_store_url: `https://play.google.com/store/apps/details?id=${dbApp.package_name.trim()}`,
            icon_url: dbApp.icon_url,
            developer: dbApp.developer || "Aadith C V",
            category: dbApp.category?.name || "Tools",
            current_play_store_version: playStoreVer,
            last_detected_version: siteModVer,
            is_active_tracking: true,
            workflow_status: "UPDATE_DETECTED",
            last_scanned_at: now,
            last_detected_at: now,
            created_at: now,
            updated_at: now,
          };

          const newCycle: RadarModdingCycle = {
            id: newCycleId,
            radar_app_id: newAppId,
            cycle_number: 1,
            target_play_store_version: playStoreVer,
            mod_version: `${playStoreVer} VIP Mod`,
            workflow_status: "UPDATE_DETECTED",
            priority: "Medium",
            assigned_modder: "Aadith C V",
            changelog: changelogText,
            created_at: now,
            updated_at: now,
          };

          state.apps.unshift(app);
          state.cycles.unshift(newCycle);
          await persistState(state);
        } else {
          // If not in catalog table, check playstore_radar_state directly
          const { data: radarSetting } = await supabase
            .from("site_settings")
            .select("setting_value")
            .eq("setting_key", "playstore_radar_state")
            .maybeSingle();

          if (radarSetting?.setting_value?.updates) {
            const updates = radarSetting.setting_value.updates;
            const update =
              updates[rawId] ||
              updates[cleanId] ||
              Object.values(updates).find(
                (u: any) =>
                  (u.packageName && u.packageName.toLowerCase() === rawId.toLowerCase()) ||
                  (u.slug && u.slug.toLowerCase() === rawId.toLowerCase())
              );

            if (update && update.packageName) {
              const now = new Date().toISOString();
              const playVer = (update.playStoreVersion || "1.0.0").replace(/^v+/i, "");
              const siteVer = (update.currentModVersion || playVer).replace(/^v+/i, "");
              const newAppId = `radar-${update.appId || rawId}`;

              app = {
                id: newAppId,
                package_name: update.packageName.trim(),
                app_name: update.appName || "Application",
                slug: update.slug,
                play_store_url: `https://play.google.com/store/apps/details?id=${update.packageName.trim()}`,
                icon_url: update.icon_url,
                developer: update.developer || "Aadith C V",
                category: "Tools",
                current_play_store_version: playVer,
                last_detected_version: siteVer,
                is_active_tracking: true,
                workflow_status: "UPDATE_DETECTED",
                last_scanned_at: update.detectedAt || now,
                last_detected_at: update.detectedAt || now,
                created_at: now,
                updated_at: now,
              };

              const newCycle: RadarModdingCycle = {
                id: `cycle-${Date.now()}`,
                radar_app_id: newAppId,
                cycle_number: 1,
                target_play_store_version: playVer,
                mod_version: `${playVer} VIP Mod`,
                workflow_status: "UPDATE_DETECTED",
                priority: "Medium",
                assigned_modder: "Aadith C V",
                changelog: update.changelog,
                created_at: now,
                updated_at: now,
              };

              state.apps.unshift(app);
              state.cycles.unshift(newCycle);
              await persistState(state);
            }
          }
        }
      } catch (err) {
        console.error("Error auto-resolving app in findRadarApp:", err);
      }
    }
  }

  // 3. Sync real detected Play Store version if available
  if (app) {
    const supabase = getDbClient();
    if (supabase) {
      try {
        const { data: radarSetting } = await supabase
          .from("site_settings")
          .select("setting_value")
          .eq("setting_key", "playstore_radar_state")
          .maybeSingle();

        if (radarSetting?.setting_value?.updates) {
          const updates = radarSetting.setting_value.updates;
          const cleanAppId = app.id.replace(/^radar-/, "");
          const update =
            updates[cleanAppId] ||
            updates[app.id] ||
            Object.values(updates).find(
              (u: any) => u.packageName === app?.package_name
            );

          if (update && update.playStoreVersion && !isPlaceholderVersion(update.playStoreVersion)) {
            const detectedPlayVer = update.playStoreVersion.replace(/^v+(?=\d)/i, "");
            const detectedSiteVer = (update.currentModVersion || "").replace(/^v+(?=\d)/i, "");

            if (app.current_play_store_version !== detectedPlayVer) {
              app.current_play_store_version = detectedPlayVer;
              if (detectedSiteVer) app.last_detected_version = detectedSiteVer;

              const matchingCycle = state.cycles.find((c) => c.radar_app_id === app?.id);
              if (matchingCycle) {
                matchingCycle.target_play_store_version = detectedPlayVer;
                matchingCycle.mod_version = `${detectedPlayVer} VIP Mod`;
                if (update.changelog) matchingCycle.changelog = update.changelog;
              }
              await persistState(state);
            }
          }
        }
      } catch { }
    }
  }

  return app;
}

export async function getRadarAppById(id: string): Promise<{
  app: RadarTrackedApp | null;
  cycles: RadarModdingCycle[];
  remarks: RadarRemark[];
  activities: RadarActivityLog[];
  releases: RadarRelease[];
}> {
  const state = await loadState();
  const app = await findRadarApp(state, id);

  if (!app) {
    return { app: null, cycles: [], remarks: [], activities: [], releases: [] };
  }

  const cycles = state.cycles
    .filter((c) => c.radar_app_id === app.id || c.radar_app_id === id)
    .sort((a, b) => b.cycle_number - a.cycle_number);

  const remarks = state.remarks
    .filter((r) => r.radar_app_id === app.id || r.radar_app_id === id)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  const activities = state.activities
    .filter((act) => act.radar_app_id === app.id || act.radar_app_id === id)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

  const releases = state.releases
    .filter((rel) => rel.radar_app_id === app.id || rel.radar_app_id === id)
    .sort((a, b) => new Date(b.released_at).getTime() - new Date(a.released_at).getTime());

  const current_cycle = cycles[0];

  return {
    app: { ...app, current_cycle, latest_remarks: remarks },
    cycles,
    remarks,
    activities,
    releases,
  };
}

export async function addRadarApp(data: {
  package_name?: string;
  play_store_url?: string;
  app_name?: string;
  admin_name?: string;
}): Promise<{ success: boolean; app?: RadarTrackedApp; error?: string }> {
  const state = await loadState();

  let pkg = data.package_name?.trim();
  if (!pkg && data.play_store_url) {
    const match = data.play_store_url.match(/id=([a-zA-Z0-9_\.]+)/);
    if (match) pkg = match[1];
  }

  if (!pkg) {
    return { success: false, error: "Valid Android Package Name or Google Play URL is required." };
  }

  // Prevent duplicate package tracking
  const existing = state.apps.find((a) => a.package_name.toLowerCase() === pkg!.toLowerCase());
  if (existing) {
    // If it was inactive or released, reactivate
    existing.is_active_tracking = true;
    if (existing.workflow_status === "MOD_RELEASED") {
      existing.workflow_status = "UPDATE_DETECTED";
    }
    await persistState(state);
    return { success: true, app: existing };
  }

  // Fetch Play Store metadata
  let name = data.app_name?.trim() || pkg;
  let iconUrl = "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=128&auto=format&fit=crop&q=80";
  let version = "v1.0.0";
  let dev = "Aadith C V";
  let cat = "Tools";

  try {
    const gplay = await getGPlay();
    const fetched = await fetchPlayStoreDetail(gplay, pkg, "us");
    if (fetched?.detail) {
      const info = fetched.detail;
      name = info.title || name;
      iconUrl = info.icon || iconUrl;
      const resolved = await resolvePlayStoreVersion(gplay, pkg, info, fetched.country);
      version = resolved ? resolved.replace(/^v+(?=\d)/i, "") : "1.0.0";
      dev = info.developer || dev;
      cat = info.genre || cat;
    }
  } catch (err: any) {
    console.warn(`Could not scrape metadata for ${pkg}:`, err.message);
  }

  const now = new Date().toISOString();
  const appId = `radar-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const cycleId = `cycle-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

  const newApp: RadarTrackedApp = {
    id: appId,
    package_name: pkg,
    app_name: name,
    play_store_url: `https://play.google.com/store/apps/details?id=${pkg}`,
    icon_url: iconUrl,
    developer: dev,
    category: cat,
    current_play_store_version: version,
    last_detected_version: version,
    is_active_tracking: true,
    workflow_status: "UPDATE_DETECTED",
    last_scanned_at: now,
    last_detected_at: now,
    created_at: now,
    updated_at: now,
  };

  const initialCycle: RadarModdingCycle = {
    id: cycleId,
    radar_app_id: appId,
    cycle_number: 1,
    target_play_store_version: version,
    workflow_status: "UPDATE_DETECTED",
    priority: "Medium",
    assigned_modder: data.admin_name || "Aadith C V",
    created_at: now,
    updated_at: now,
  };

  const activity: RadarActivityLog = {
    id: `act-${Date.now()}`,
    radar_app_id: appId,
    app_name: name,
    action: "APPLICATION_ADDED_TO_RADAR",
    from_status: undefined,
    to_status: "UPDATE_DETECTED",
    performed_by: data.admin_name || "Admin",
    notes: `Added to Version Radar tracking. Play Store version: ${version}`,
    created_at: now,
  };

  state.apps = [newApp, ...state.apps];
  state.cycles = [initialCycle, ...state.cycles];
  state.activities = [activity, ...state.activities];

  await persistState(state);

  // Send Telegram Notification
  await dispatchTelegramNotification({
    type: "UPDATE_DETECTED",
    app: newApp,
    version,
    performedBy: data.admin_name || "Admin",
  });

  return { success: true, app: newApp };
}

export async function removeRadarApp(id: string): Promise<boolean> {
  const state = await loadState();
  const app = await findRadarApp(state, id);
  if (!app) return false;

  // Soft delete / archive
  app.is_active_tracking = false;
  state.activities.unshift({
    id: `act-${Date.now()}`,
    radar_app_id: app.id,
    app_name: app.app_name,
    action: "REMOVED_FROM_ACTIVE_TRACKING",
    performed_by: "Admin",
    created_at: new Date().toISOString(),
  });

  await persistState(state);
  return true;
}

export async function toggleRadarAppUrgent(
  id: string,
  isUrgent: boolean
): Promise<{ success: boolean; app?: RadarTrackedApp }> {
  return withStateLock(async () => {
    const state = await loadState();
    const app = await findRadarApp(state, id);
    if (!app) return { success: false };

    const now = new Date().toISOString();
    app.is_urgent = isUrgent;
    app.updated_at = now;

    // Also update current cycle priority to Critical when marked urgent
    const activeCycle = state.cycles.find(
      (c) => c.radar_app_id === app.id && c.workflow_status !== "MOD_RELEASED"
    );
    if (activeCycle) {
      activeCycle.priority = isUrgent ? "Critical" : activeCycle.priority === "Critical" ? "High" : activeCycle.priority;
      activeCycle.updated_at = now;
    }

    state.activities.unshift({
      id: `act-${Date.now()}`,
      radar_app_id: app.id,
      app_name: app.app_name,
      action: isUrgent ? "MARKED_URGENT_UPDATE" : "UNMARKED_URGENT_UPDATE",
      performed_by: "Admin",
      created_at: now,
    });

    await persistState(state);
    return { success: true, app };
  });
}

// ==============================================================================
// 3. ADMIN-CONTROLLED MODDING WORKFLOW TRANSITIONS
// ==============================================================================

/**
 * Synchronizes the app's workflow status into playstore_radar_state in site_settings
 * so the DashboardRadarWidget instantly mutes and hides apps in progress, or removes released ones.
 */
async function syncRadarStateWorkflowStatus(
  app: RadarTrackedApp,
  status: RadarWorkflowStatus
) {
  return withRadarStateLock(async () => {
    try {
      const radarState = await getRadarState();
      let changed = false;
      const rawId = (app.id || "").replace(/^radar-/, "");
      const targetPkg = (app.package_name || "").toLowerCase();

      for (const [key, update] of Object.entries(radarState.updates || {})) {
        if (!update) continue;
        const updatePkg = (update.packageName || "").toLowerCase();
        const updateId = (update.appId || "").toLowerCase();

        if (
          updateId === app.id.toLowerCase() ||
          updateId === rawId.toLowerCase() ||
          updatePkg === targetPkg
        ) {
          if (status === "MOD_RELEASED") {
            delete radarState.updates[key];
            changed = true;
          } else {
            update.workflowStatus = status;
            update.isMuted = true;
            changed = true;
          }
        }
      }

      if (changed) {
        await saveRadarState(radarState);
      }
    } catch (err) {
      console.warn("syncRadarStateWorkflowStatus error:", err);
    }
  });
}

/**
 * 1 -> 2: Transition from UPDATE_DETECTED to MODDING_STARTED
 */
export async function transitionToModdingStarted(params: {
  appId: string;
  adminName: string;
  remarks: string;
  targetVersion?: string;
  internalInstructions?: string;
  requiredModifications?: string;
  knownIssues?: string;
  testingRequirements?: string;
  assignedModder?: string;
  priority?: RadarPriority;
}): Promise<{ success: boolean; error?: string }> {
  const result = await withStateLock(async () => {
    const state = await loadState({ skipReconcile: true });
    const app = await findRadarApp(state, params.appId);
    if (!app) return { success: false as const, error: "Application not found" };

    const prevStatus = app.workflow_status;
    const now = new Date().toISOString();

    const cleanPassedVer = params.targetVersion
      ? String(params.targetVersion).replace(/^v+/i, "").trim()
      : "";
    if (cleanPassedVer && !isPlaceholderVersion(cleanPassedVer)) {
      if (isPlaceholderVersion(app.current_play_store_version) || isNewerVersion(cleanPassedVer, app.current_play_store_version)) {
        app.current_play_store_version = cleanPassedVer;
      }
      if (isPlaceholderVersion(app.last_detected_version)) {
        app.last_detected_version = cleanPassedVer;
      }
    }

    // 1. Update Application status
    app.workflow_status = "MODDING_STARTED";
    app.updated_at = now;

    // 2. Find or create current cycle
    let cycle = state.cycles.find((c) => c.radar_app_id === app.id || c.radar_app_id === params.appId);
    if (!cycle || cycle.workflow_status === "MOD_RELEASED") {
      cycle = {
        id: `cycle-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        radar_app_id: app.id,
        cycle_number: (state.cycles.filter((c) => c.radar_app_id === app.id).length || 0) + 1,
        target_play_store_version: app.current_play_store_version,
        workflow_status: "MODDING_STARTED",
        priority: params.priority || "Medium",
        assigned_modder: params.assignedModder || "Aadith C V",
        modding_started_at: now,
        created_at: now,
        updated_at: now,
      };
      state.cycles.unshift(cycle);
    } else {
      cycle.workflow_status = "MODDING_STARTED";
      if (!isPlaceholderVersion(app.current_play_store_version)) {
        cycle.target_play_store_version = app.current_play_store_version;
        cycle.mod_version = `${app.current_play_store_version} VIP Mod`;
      }
      cycle.priority = params.priority || cycle.priority;
      cycle.assigned_modder = params.assignedModder || cycle.assigned_modder;
      cycle.modding_started_at = now;
      cycle.updated_at = now;
    }

    // 3. Save multiline remarks & instructions
    if (params.remarks || params.internalInstructions) {
      const remark: RadarRemark = {
        id: `rem-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        radar_app_id: app.id,
        cycle_id: cycle.id,
        admin_name: params.adminName || "Admin",
        remarks: params.remarks,
        internal_instructions: params.internalInstructions,
        required_modifications: params.requiredModifications,
        known_issues: params.knownIssues,
        testing_requirements: params.testingRequirements,
        created_at: now,
        updated_at: now,
      };
      state.remarks.unshift(remark);
    }

    // 4. Record Activity
    state.activities.unshift({
      id: `act-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      radar_app_id: app.id,
      app_name: app.app_name,
      action: "MODDING_STARTED",
      from_status: prevStatus,
      to_status: "MODDING_STARTED",
      performed_by: params.adminName || "Admin",
      notes: `Modder: ${params.assignedModder || "Aadith C V"} • Priority: ${params.priority || "Medium"}`,
      created_at: now,
    });

    await persistState(state);
    return { success: true as const, app };
  });

  if (!result.success) {
    return { success: false, error: result.error };
  }

  // Sync into playstore_radar_state so dashboard widget updates immediately (serialized via radarStateLock)
  syncRadarStateWorkflowStatus(result.app, "MODDING_STARTED").catch((err) =>
    console.error("syncRadarStateWorkflowStatus error:", err)
  );

  // Telegram alert non-blocking
  dispatchTelegramNotification({
    type: "MODDING_STARTED",
    app: result.app,
    priority: params.priority || "Medium",
    modder: params.assignedModder || "Aadith C V",
    notes: params.remarks,
    performedBy: params.adminName,
  }).catch((err) => console.error("dispatchTelegramNotification error:", err));

  return { success: true };
}

/**
 * 2 -> 3: Transition from MODDING_STARTED to MODDED_COMPLETED
 */
export async function transitionToModdedCompleted(params: {
  appId: string;
  adminName: string;
  completionRemarks?: string;
}): Promise<{ success: boolean; error?: string }> {
  const state = await loadState();
  const app = await findRadarApp(state, params.appId);
  if (!app) return { success: false, error: "Application not found" };

  const prevStatus = app.workflow_status;
  const now = new Date().toISOString();

  app.workflow_status = "MODDED_COMPLETED";
  app.updated_at = now;

  const cycle = state.cycles.find((c) => c.radar_app_id === app.id || c.radar_app_id === params.appId);
  if (cycle) {
    cycle.workflow_status = "MODDED_COMPLETED";
    cycle.modded_completed_at = now;
    cycle.updated_at = now;
  }

  if (params.completionRemarks) {
    state.remarks.unshift({
      id: `rem-${Date.now()}`,
      radar_app_id: app.id,
      cycle_id: cycle?.id,
      admin_name: params.adminName || "Admin",
      remarks: params.completionRemarks,
      created_at: now,
      updated_at: now,
    });
  }

  state.activities.unshift({
    id: `act-${Date.now()}`,
    radar_app_id: app.id,
    app_name: app.app_name,
    action: "MODDED_COMPLETED",
    from_status: prevStatus,
    to_status: "MODDED_COMPLETED",
    performed_by: params.adminName || "Admin",
    notes: params.completionRemarks || "Modding phase completed successfully.",
    created_at: now,
  });

  await persistState(state);

  await syncRadarStateWorkflowStatus(app, "MODDED_COMPLETED");

  await dispatchTelegramNotification({
    type: "MODDED_COMPLETED",
    app,
    performedBy: params.adminName,
    notes: params.completionRemarks,
  });

  return { success: true };
}

/**
 * 3 -> 4: Transition to READY_TO_PUBLISH
 */
export async function transitionToReadyToPublish(params: {
  appId: string;
  adminName: string;
  finalModVersion: string;
  downloadUrl?: string;
  releaseNotes?: string;
}): Promise<{ success: boolean; error?: string }> {
  const state = await loadState();
  const app = await findRadarApp(state, params.appId);
  if (!app) return { success: false, error: "Application not found" };

  const prevStatus = app.workflow_status;
  const now = new Date().toISOString();

  app.workflow_status = "READY_TO_PUBLISH";
  app.updated_at = now;

  const cycle = state.cycles.find((c) => c.radar_app_id === app.id || c.radar_app_id === params.appId);
  if (cycle) {
    cycle.workflow_status = "READY_TO_PUBLISH";
    cycle.mod_version = params.finalModVersion;
    cycle.download_url = params.downloadUrl;
    cycle.changelog = params.releaseNotes;
    cycle.ready_to_publish_at = now;
    cycle.updated_at = now;
  }

  state.activities.unshift({
    id: `act-${Date.now()}`,
    radar_app_id: app.id,
    app_name: app.app_name,
    action: "READY_TO_PUBLISH",
    from_status: prevStatus,
    to_status: "READY_TO_PUBLISH",
    performed_by: params.adminName || "Admin",
    notes: `Version: ${params.finalModVersion}`,
    created_at: now,
  });

  await persistState(state);

  await syncRadarStateWorkflowStatus(app, "READY_TO_PUBLISH");

  await dispatchTelegramNotification({
    type: "READY_TO_PUBLISH",
    app,
    version: params.finalModVersion,
    performedBy: params.adminName,
  });

  return { success: true };
}

/**
 * 4 -> 5: Transition to MOD_RELEASED - AUTOMATIC RADAR REMOVAL
 * MANDATORY REQUIREMENT:
 * 1. Change application status to MOD_RELEASED.
 * 2. Save release details in database.
 * 3. Automatically remove from Active Radar (Active Radar filters by != MOD_RELEASED).
 * 4. Move to Release History.
 * 5. Update stats immediately.
 */
export async function transitionToModReleased(params: {
  appId: string;
  adminName: string;
  releasedModVersion: string;
  downloadUrl: string;
  changelog?: string;
  releaseRemarks?: string;
}): Promise<{ success: boolean; release?: RadarRelease; error?: string }> {
  const state = await loadState();
  const app = await findRadarApp(state, params.appId);
  if (!app) return { success: false, error: "Application not found" };

  const prevStatus = app.workflow_status;
  const now = new Date().toISOString();

  // 1. Change status to MOD_RELEASED
  app.workflow_status = "MOD_RELEASED";
  app.updated_at = now;

  const cycle = state.cycles.find((c) => c.radar_app_id === app.id || c.radar_app_id === params.appId);
  if (cycle) {
    cycle.workflow_status = "MOD_RELEASED";
    cycle.mod_version = params.releasedModVersion;
    cycle.download_url = params.downloadUrl;
    cycle.changelog = params.changelog;
    cycle.released_at = now;
    cycle.updated_at = now;
  }

  // 2. Save permanent release record in Release History
  const releaseRecord: RadarRelease = {
    id: `rel-${Date.now()}`,
    radar_app_id: app.id,
    cycle_id: cycle?.id,
    app_name: app.app_name,
    package_name: app.package_name,
    icon_url: app.icon_url,
    original_play_store_version: app.current_play_store_version,
    released_mod_version: params.releasedModVersion,
    download_url: params.downloadUrl,
    changelog: params.changelog,
    release_remarks: params.releaseRemarks,
    released_by: params.adminName || "Admin",
    released_at: now,
    created_at: now,
  };

  state.releases.unshift(releaseRecord);

  // 3. Record audit activity
  state.activities.unshift({
    id: `act-${Date.now()}`,
    radar_app_id: app.id,
    app_name: app.app_name,
    action: "MOD_RELEASED",
    from_status: prevStatus,
    to_status: "MOD_RELEASED",
    performed_by: params.adminName || "Admin",
    notes: `Released ${params.releasedModVersion}. Automatically archived from Active Radar.`,
    created_at: now,
  });

  // 4. Automatically persist state and update stats
  await persistState(state);

  // Automatically remove from playstore_radar_state updates
  await syncRadarStateWorkflowStatus(app, "MOD_RELEASED");

  // 5. Telegram broadcast & alert
  await dispatchTelegramNotification({
    type: "MOD_RELEASED",
    app,
    version: params.releasedModVersion,
    downloadUrl: params.downloadUrl,
    performedBy: params.adminName,
  });

  return { success: true, release: releaseRecord };
}

// ==============================================================================
// 4. REMARKS & ACTIVITY AUDIT TIMELINE
// ==============================================================================

export async function addRadarRemark(params: {
  appId: string;
  adminName: string;
  remarks: string;
  internalInstructions?: string;
  testingRequirements?: string;
}): Promise<RadarRemark | null> {
  const state = await loadState();
  const app = await findRadarApp(state, params.appId);
  if (!app) return null;

  const now = new Date().toISOString();
  const remark: RadarRemark = {
    id: `rem-${Date.now()}`,
    radar_app_id: app.id,
    admin_name: params.adminName || "Admin",
    remarks: params.remarks,
    internal_instructions: params.internalInstructions,
    testing_requirements: params.testingRequirements,
    created_at: now,
    updated_at: now,
  };

  state.remarks.unshift(remark);

  state.activities.unshift({
    id: `act-${Date.now()}`,
    radar_app_id: app.id,
    app_name: app.app_name,
    action: "REMARK_ADDED",
    performed_by: params.adminName || "Admin",
    notes: params.remarks.slice(0, 100),
    created_at: now,
  });

  await persistState(state);
  return remark;
}

export async function getRadarReleases(search?: string): Promise<RadarRelease[]> {
  const state = await loadState({ skipReconcile: true });
  let list = [...state.releases];

  if (search) {
    const q = search.toLowerCase().trim();
    list = list.filter(
      (r) =>
        r.app_name.toLowerCase().includes(q) ||
        r.package_name.toLowerCase().includes(q) ||
        r.released_mod_version.toLowerCase().includes(q)
    );
  }

  return list;
}

export async function getRadarLogs(): Promise<{
  scannerLogs: RadarScannerLog[];
  activityLogs: RadarActivityLog[];
}> {
  const state = await loadState({ skipReconcile: true });
  return {
    scannerLogs: state.scannerLogs.slice(0, 50),
    activityLogs: state.activities.slice(0, 100),
  };
}

// ==============================================================================
// 5. PLAY STORE AUTOMATED & MANUAL SCANNER ENGINE
// ==============================================================================

export async function runPlayStoreRadarScan(options?: {
  triggerType?: "cron" | "manual" | "webhook";
  adminName?: string;
}): Promise<{
  totalScanned: number;
  updatesDetected: number;
  errorsCount: number;
  updatedApps: Array<{ name: string; oldVersion: string; newVersion: string }>;
}> {
  const state = await loadState();
  const activeApps = state.apps.filter((a) => a.is_active_tracking);
  const trigger = options?.triggerType || "manual";

  let gplay: any = null;
  try {
    gplay = await getGPlay();
  } catch (err: any) {
    return {
      totalScanned: 0,
      updatesDetected: 0,
      errorsCount: 1,
      updatedApps: [],
    };
  }

  let updatesFound = 0;
  let errorsCount = 0;
  const updatedApps: Array<{ name: string; oldVersion: string; newVersion: string }> = [];
  const now = new Date().toISOString();

  for (const app of activeApps) {
    try {
      const fetched = await fetchPlayStoreDetail(gplay, app.package_name, "us");
      if (!fetched?.detail) continue;
      app.last_scanned_at = now;

      const storeVersion = await resolvePlayStoreVersion(gplay, app.package_name, fetched.detail, fetched.country);
      if (!storeVersion) {
        continue;
      }
      const currentVersion = app.current_play_store_version || "v1.0.0";

      // Check if store version is strictly newer
      if (isNewerVersion(storeVersion, currentVersion)) {
        const oldVer = currentVersion;
        app.current_play_store_version = storeVersion;
        app.last_detected_version = storeVersion;
        app.last_detected_at = now;

        // MANDATORY RULE 11: If app was MOD_RELEASED, move back into Active Radar
        // Set its workflow status to UPDATE_DETECTED and create a new modding cycle
        app.workflow_status = "UPDATE_DETECTED";

        const newCycle: RadarModdingCycle = {
          id: `cycle-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
          radar_app_id: app.id,
          cycle_number: (state.cycles.filter((c) => c.radar_app_id === app.id).length || 0) + 1,
          target_play_store_version: storeVersion,
          workflow_status: "UPDATE_DETECTED",
          priority: "High",
          assigned_modder: "Aadith C V",
          created_at: now,
          updated_at: now,
        };
        state.cycles.unshift(newCycle);

        state.activities.unshift({
          id: `act-${Date.now()}`,
          radar_app_id: app.id,
          app_name: app.app_name,
          action: "NEW_VERSION_DETECTED_ON_PLAY_STORE",
          from_status: "MOD_RELEASED",
          to_status: "UPDATE_DETECTED",
          performed_by: "Radar Scanner",
          notes: `Detected Play Store update: ${oldVer} ➔ ${storeVersion}`,
          created_at: now,
        });

        updatesFound++;
        updatedApps.push({
          name: app.app_name,
          oldVersion: oldVer,
          newVersion: storeVersion,
        });

        // Instant Telegram alert for detected update
        await dispatchTelegramNotification({
          type: "UPDATE_DETECTED",
          app,
          version: storeVersion,
          oldVersion: oldVer,
          changelog: decodeHtmlEntities(fetched.detail.recentChanges),
        });
      }
    } catch (err: any) {
      errorsCount++;
    }
  }

  // Record scanner log
  state.scannerLogs.unshift({
    id: `scan-${Date.now()}`,
    trigger_type: trigger,
    scanned_count: activeApps.length,
    updates_detected: updatesFound,
    errors_count: errorsCount,
    details: { updatedApps },
    error_summary: errorsCount > 0 ? `${errorsCount} packages could not be reached.` : undefined,
    executed_at: now,
  });

  await persistState(state);

  return {
    totalScanned: activeApps.length,
    updatesDetected: updatesFound,
    errorsCount,
    updatedApps,
  };
}

// ==============================================================================
// 6. TELEGRAM NOTIFICATIONS DISPATCHER
// ==============================================================================

async function dispatchTelegramNotification(params: {
  type: RadarWorkflowStatus;
  app: RadarTrackedApp;
  version?: string;
  oldVersion?: string;
  priority?: RadarPriority;
  modder?: string;
  notes?: string;
  changelog?: string;
  downloadUrl?: string;
  performedBy?: string;
}) {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const adminChatId = settings.telegramAdminChatId || 1343548529;

    if (!token || !adminChatId) return;

    let title = "";
    let emoji = "🚨";
    let messageBody = "";

    switch (params.type) {
      case "UPDATE_DETECTED":
        title = "NEW PLAY STORE UPDATE DETECTED";
        emoji = "🚨";
        messageBody =
          `📦 <b>App:</b> ${params.app.app_name}\n` +
          `🏷️ <b>Package:</b> <code>${params.app.package_name}</code>\n` +
          (params.oldVersion ? `📊 <b>Previous Version:</b> <code>${params.oldVersion}</code>\n` : "") +
          `✨ <b>New Store Version:</b> <code>${params.version || params.app.current_play_store_version}</code>\n\n` +
          (params.changelog ? `📝 <b>Changelog:</b>\n<i>${params.changelog.slice(0, 150)}</i>\n\n` : "") +
          `📍 <b>Status:</b> <code>UPDATE DETECTED</code>\n` +
          `⚡ Action required: Review in Radar and start modding.`;
        break;

      case "MODDING_STARTED":
        title = "MODDING STARTED";
        emoji = "🛠️";
        messageBody =
          `📦 <b>App:</b> ${params.app.app_name}\n` +
          `🎯 <b>Target Version:</b> <code>${params.app.current_play_store_version}</code>\n` +
          `👤 <b>Assigned Modder:</b> ${params.modder || "Aadith C V"}\n` +
          `🔥 <b>Priority:</b> <b>${params.priority || "Medium"}</b>\n` +
          `👤 <b>Updated by:</b> ${params.performedBy || "Admin"}\n\n` +
          (params.notes ? `📋 <b>Internal Instructions:</b>\n<i>${params.notes.slice(0, 200)}</i>\n\n` : "") +
          `📍 <b>Status:</b> <code>MODDING IN PROGRESS</code>`;
        break;

      case "MODDED_COMPLETED":
        title = "MOD COMPLETED — READY FOR TESTING";
        emoji = "✅";
        messageBody =
          `📦 <b>App:</b> ${params.app.app_name}\n` +
          `🏷️ <b>Version:</b> <code>${params.app.current_play_store_version}</code>\n` +
          `👤 <b>Completed by:</b> ${params.performedBy || "Admin"}\n\n` +
          (params.notes ? `📝 <b>Remarks:</b>\n<i>${params.notes.slice(0, 150)}</i>\n\n` : "") +
          `📍 <b>Status:</b> <code>MODDED COMPLETED</code>\n` +
          `⚡ Awaiting final publishing readiness check.`;
        break;

      case "READY_TO_PUBLISH":
        title = "READY TO PUBLISH";
        emoji = "📦";
        messageBody =
          `📦 <b>App:</b> ${params.app.app_name}\n` +
          `🏷️ <b>Mod Release Version:</b> <code>${params.version}</code>\n` +
          `👤 <b>Prepared by:</b> ${params.performedBy || "Admin"}\n\n` +
          `📍 <b>Status:</b> <code>READY TO PUBLISH</code>\n` +
          `⚡ 1-click away from public website & channel release.`;
        break;

      case "MOD_RELEASED":
        title = "MOD OFFICIALLY RELEASED & ARCHIVED";
        emoji = "🚀";
        messageBody =
          `📦 <b>App:</b> ${params.app.app_name}\n` +
          `🏷️ <b>Published Version:</b> <code>${params.version}</code>\n` +
          `🔗 <b>Live Download:</b> <a href="${params.downloadUrl}">${params.downloadUrl}</a>\n` +
          `👤 <b>Released by:</b> ${params.performedBy || "Admin"}\n\n` +
          `✨ <i>Successfully archived from Active Radar. Ready for public downloads!</i>`;
        break;
    }

    const inlineKeyboard = [
      [
        {
          text: `🔍 Open ${params.app.app_name.slice(0, 16)} in Radar`,
          url: `https://www.awtmods.in/admin/radar/apps/${params.app.id}`,
        },
      ],
      [
        { text: "🎛️ Radar Dashboard", url: "https://www.awtmods.in/admin/radar" },
        { text: "📥 Modding Queue", url: "https://www.awtmods.in/admin/radar/queue" },
      ],
    ];

    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminChatId,
        text: `${emoji} <b>[RADAR] ${title}</b>\n\n${messageBody}`,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: inlineKeyboard },
      }),
    });
  } catch (err) {
    console.warn("Failed to dispatch Telegram radar notification:", err);
  }
}
