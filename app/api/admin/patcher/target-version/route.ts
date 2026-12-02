import { NextResponse } from "next/server";
import { getDbClient } from "@/lib/db";
import { isPlaceholderVersion } from "@/lib/version-comparator";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const pkg = (searchParams.get("package") || searchParams.get("packageName") || "")
      .trim()
      .toLowerCase();

    if (!pkg) {
      return NextResponse.json(
        { success: false, error: "package query parameter is required" },
        { status: 400 }
      );
    }

    const supabase = getDbClient();
    if (!supabase) {
      return NextResponse.json(
        { success: false, error: "Database unavailable" },
        { status: 500 }
      );
    }

    let targetVersionName: string | null = null;
    let workflowStatus: string | null = null;
    let siteVersionCode: number | null = null;
    let siteVersionName: string | null = null;
    let hasRealRelease = false;

    // 1. Check Radar Engine Full State (Modding Queue & Active Radar)
    const { data: engineDoc } = await supabase
      .from("site_settings")
      .select("setting_value")
      .eq("setting_key", "radar_engine_full_state")
      .maybeSingle();

    const engineApps = (engineDoc?.setting_value?.apps || []) as any[];
    const engineCycles = (engineDoc?.setting_value?.cycles || []) as any[];

    const matchedRadarApp = engineApps.find(
      (a) => (a.package_name || "").trim().toLowerCase() === pkg
    );

    if (matchedRadarApp) {
      const activeCycle = engineCycles.find(
        (c) => c.radar_app_id === matchedRadarApp.id
      );
      const rawTarget =
        activeCycle?.target_play_store_version ||
        matchedRadarApp.current_play_store_version ||
        "";
      if (rawTarget) {
        const cleaned = String(rawTarget).replace(/^v+(?=\d)/i, "").trim();
        targetVersionName = isPlaceholderVersion(cleaned) ? null : cleaned;
      }
      workflowStatus = matchedRadarApp.workflow_status || null;
    }

    // 2. Fallback / cross-check Play Store Radar State
    if (isPlaceholderVersion(targetVersionName)) {
      const { data: radarDoc } = await supabase
        .from("site_settings")
        .select("setting_value")
        .eq("setting_key", "playstore_radar_state")
        .maybeSingle();

      const updates = (radarDoc?.setting_value?.updates || {}) as Record<string, any>;
      const matchedUpdate = Object.values(updates).find(
        (u: any) => (u?.packageName || "").trim().toLowerCase() === pkg
      );
      if (matchedUpdate?.playStoreVersion) {
        const radarVer = String(matchedUpdate.playStoreVersion)
          .replace(/^v+/i, "")
          .trim();
        if (!isPlaceholderVersion(radarVer) || !targetVersionName) {
          targetVersionName = radarVer;
        }
        workflowStatus = workflowStatus || matchedUpdate.workflowStatus || null;
      }
    }

    // 3. Check existing site application_versions for latest version_code & real download mirror
    const { data: appRow } = await supabase
      .from("applications")
      .select("id, status, versions:application_versions(version_name, version_code, is_latest, status, download_sources(download_url, is_active))")
      .ilike("package_name", pkg)
      .maybeSingle();

    if (appRow?.versions && Array.isArray(appRow.versions) && appRow.versions.length > 0) {
      const latestVer =
        appRow.versions.find((v: any) => v.is_latest) ||
        [...appRow.versions].sort((a: any, b: any) => (b.version_code || 0) - (a.version_code || 0))[0];
      if (latestVer?.version_code) {
        siteVersionCode = Number(latestVer.version_code);
      }
      if (latestVer?.version_name) {
        siteVersionName = String(latestVer.version_name).replace(/^v+/i, "").trim();
      }
      if (isPlaceholderVersion(targetVersionName) && siteVersionName && (!isPlaceholderVersion(siteVersionName) || !targetVersionName)) {
        targetVersionName = siteVersionName;
      }

      const sources = Array.isArray(latestVer?.download_sources) ? latestVer.download_sources : [];
      const hasRealMirror = sources.some((s: any) => {
        if (s?.is_active === false) return false;
        const u = String(s?.download_url || "").trim().toLowerCase().replace(/\/+$/, "");
        if (!u || u === "https://t.me/awtmods" || u === "http://t.me/awtmods") return false;
        return u.startsWith("http://") || u.startsWith("https://");
      });
      hasRealRelease = Boolean(
        appRow.status === "published" &&
          latestVer?.status !== "draft" &&
          (siteVersionCode || 0) > 1 &&
          hasRealMirror
      );
    }

    return NextResponse.json({
      success: true,
      packageName: pkg,
      targetVersionName,
      siteVersionName,
      siteVersionCode,
      hasRealRelease,
      workflowStatus,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || "Failed to resolve target version" },
      { status: 500 }
    );
  }
}
