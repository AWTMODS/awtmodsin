import { createClient } from "@supabase/supabase-js";
import { unstable_cache, revalidateTag } from "next/cache";
import { createServerSupabaseClient } from "./supabase/server";
import { createNeonCompatClient } from "./neon-compat";
import { getEnv } from "./env";
import {
  initialCategories,
  initialSiteSettings,
} from "./data/mock-data";
import {
  Application,
  AppCategory,
  ApplicationVersion,
  SiteSettings,
  UserReport,
  DownloadEvent,
  ApplicationReview,
} from "./types";

const DEFAULT_SUPABASE_URL = "https://uzmskxruuvfgokststox.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY =
  "sb_publishable_GDnnEMuWJQLDOMSlvox7CA_e-bPy7LR";
const DEFAULT_SUPABASE_SERVICE_ROLE_KEY = "";

// In-memory fallback state
let memoryApps: Application[] = [];
let memoryCategories: AppCategory[] = [...initialCategories];
let memorySettings: SiteSettings = { ...initialSiteSettings };
let memoryReports: UserReport[] = [];
let memoryDownloads: DownloadEvent[] = [];

// High performance in-memory TTL caching (cleared instantly on admin mutations)
let cachedCategories: { data: AppCategory[]; timestamp: number } | null = null;
let cachedSettings: { data: SiteSettings; timestamp: number } | null = null;
let cachedStats: { data: any; timestamp: number } | null = null;
const cachedAppsMap = new Map<string, { data: { applications: Application[]; total: number }; timestamp: number }>();
const cachedSlugMap = new Map<string, { data: Application | null; timestamp: number }>();
const cachedChartMap = new Map<number, { data: { date: string; downloads: number }[]; timestamp: number }>();
let cachedAdminTopApps: { data: Application[]; timestamp: number } | null = null;

export function invalidateDbCache() {
  cachedCategories = null;
  cachedSettings = null;
  cachedStats = null;
  cachedAdminTopApps = null;
  cachedAppsMap.clear();
  cachedSlugMap.clear();
  cachedChartMap.clear();
  try {
    revalidateTag("admin-db");
  } catch {
    // Ignore outside Next.js request context
  }
}

// Persistent singleton Supabase client with HTTP connection pooling
let sharedSupabaseClient: any = null;

export function resetDbClient(connStrOverride?: string) {
  sharedSupabaseClient = connStrOverride ? createNeonCompatClient(connStrOverride) : null;
  invalidateDbCache();
}

export function getDbClient() {
  if (sharedSupabaseClient) return sharedSupabaseClient;

  // Prefer Postgres pooler (auto-resolves active provider Neon/Supabase from infra_routing_config)
  if (process.env.DATABASE_URL || process.env.SUPABASE_DATABASE_URL || process.env.SECONDARY_DATABASE_URL) {
    const neonClient = createNeonCompatClient();
    if (neonClient) {
      sharedSupabaseClient = neonClient;
      return sharedSupabaseClient;
    }
  }

  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    DEFAULT_SUPABASE_URL;

  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    DEFAULT_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    DEFAULT_SUPABASE_ANON_KEY;

  sharedSupabaseClient = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  return sharedSupabaseClient;
}

// ==========================================
// APPLICATIONS QUERIES
// ==========================================

export async function getAllPublishedAppsForSitemap(): Promise<Array<{ slug: string; updated_at: string }>> {
  const supabase = getDbClient();
  if (!supabase) return [];
  try {
    const { data } = await supabase
      .from("applications")
      .select("slug, updated_at")
      .eq("status", "published")
      .order("updated_at", { ascending: false });
    return data || [];
  } catch (err) {
    console.error("Error fetching sitemap apps:", err);
    return [];
  }
}

const APP_LIST_SELECT =
  "id, name, slug, package_name, developer, category_id, platform, short_description, icon_url, android_requirement, is_featured, is_trending, status, rating, reviews_count, mod_features, created_at, updated_at, category:categories(*), versions:application_versions(*, download_sources(*))";

export async function getApplications(options?: {
  categorySlug?: string;
  platform?: string;
  status?: string;
  search?: string;
  featured?: boolean;
  trending?: boolean;
  limit?: number;
  offset?: number;
  sortBy?: "newest" | "updated" | "oldest" | "downloads" | "alphabetical";
}): Promise<{ applications: Application[]; total: number }> {
  const cacheKey = JSON.stringify(options || {});
  const now = Date.now();
  // Cache public queries for 60s and admin queries (status: "all") for 15s (cleared on admin mutations)
  const ttlMs = options?.status === "all" ? 15000 : 60000;
  const cached = cachedAppsMap.get(cacheKey);
  if (cached && now - cached.timestamp < ttlMs) {
    return cached.data;
  }

  const supabase = getDbClient();

  if (supabase) {
    try {
      let query = supabase.from("applications").select(
        APP_LIST_SELECT,
        { count: "exact" }
      );

      if (options?.platform) {
        query = query.eq("platform", options.platform);
      }

      if (options?.status && options.status !== "all") {
        query = query.eq("status", options.status);
      } else if (!options?.status) {
        query = query.eq("status", "published");
      }

      if (options?.featured !== undefined) {
        query = query.eq("is_featured", options.featured);
      }

      if (options?.trending !== undefined) {
        query = query.eq("is_trending", options.trending);
      }

      if (options?.categorySlug) {
        const { data: cat } = await supabase
          .from("categories")
          .select("id")
          .eq("slug", options.categorySlug)
          .single();
        if (cat) {
          query = query.eq("category_id", cat.id);
        }
      }

      if (options?.search) {
        query = query.or(
          `name.ilike.%${options.search}%,developer.ilike.%${options.search}%,package_name.ilike.%${options.search}%`
        );
      }

      if (options?.sortBy === "oldest") {
        query = query.order("created_at", { ascending: true });
      } else if (options?.sortBy === "alphabetical") {
        query = query.order("name", { ascending: true });
      } else if (options?.sortBy === "updated") {
        query = query.order("updated_at", { ascending: false });
      } else {
        query = query.order("created_at", { ascending: false });
      }

      if (options?.limit) {
        const from = options.offset || 0;
        query = query.range(from, from + options.limit - 1);
      }

      const { data, count, error } = await query;
      if (!error && data) {
        // Fetch original download counts from downloads table
        const appIds = data.map((item: any) => item.id);
        const dlCounts: Record<string, number> = {};

        if (appIds.length > 0 && appIds.length <= 100) {
          const { data: dlData } = await supabase
            .from("downloads")
            .select("application_id")
            .in("application_id", appIds);

          if (dlData) {
            dlData.forEach((row: any) => {
              dlCounts[row.application_id] = (dlCounts[row.application_id] || 0) + 1;
            });
          }
        }

        const apps = data.map((item: any) => ({
          ...item,
          downloads_count: dlCounts[item.id] || 0,
          latest_version:
            item.versions?.find((v: any) => v.is_latest) || item.versions?.[0],
        }));
        const result = { applications: apps, total: count || apps.length };
        cachedAppsMap.set(cacheKey, { data: result, timestamp: now });
        return result;
      }
    } catch {
      // Fallback
    }
  }

  // Memory fallback logic
  let filtered = [...memoryApps];

  if (options?.status && options.status !== "all") {
    filtered = filtered.filter((a) => a.status === options.status);
  } else if (!options?.status) {
    filtered = filtered.filter((a) => a.status === "published");
  }

  if (options?.platform) {
    filtered = filtered.filter((a) => (a as any).platform === options.platform);
  }

  if (options?.featured !== undefined) {
    filtered = filtered.filter((a) => a.is_featured === options.featured);
  }

  if (options?.trending !== undefined) {
    filtered = filtered.filter((a) => a.is_trending === options.trending);
  }

  if (options?.categorySlug) {
    filtered = filtered.filter(
      (a) => a.category?.slug.toLowerCase() === options.categorySlug?.toLowerCase()
    );
  }

  if (options?.search) {
    const q = options.search.toLowerCase();
    filtered = filtered.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.developer.toLowerCase().includes(q) ||
        a.package_name.toLowerCase().includes(q)
    );
  }

  if (options?.sortBy === "oldest") {
    filtered.sort(
      (a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
  } else if (options?.sortBy === "alphabetical") {
    filtered.sort((a, b) => a.name.localeCompare(b.name));
  } else if (options?.sortBy === "updated") {
    filtered.sort(
      (a, b) =>
        new Date(b.updated_at || b.created_at).getTime() -
        new Date(a.updated_at || a.created_at).getTime()
    );
  } else {
    filtered.sort(
      (a, b) =>
        new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
  }

  const total = filtered.length;

  if (options?.limit) {
    const offset = options.offset || 0;
    filtered = filtered.slice(offset, offset + options.limit);
  }

  return { applications: filtered, total };
}

export async function getApplicationBySlug(slug: string): Promise<Application | null> {
  const cleanSlug = slug ? slug.replace(/\.html$/i, "").trim() : "";
  const legacyAliases: Record<string, string> = {
    "spotify-premium-mod-1793814592151": "spotify-premium",
    "minecraft-pocket-edition-1793815123541": "minecraft-mod-apk",
  };
  const targetSlug = legacyAliases[cleanSlug] || cleanSlug;
  const strippedTimestampSlug = targetSlug.replace(/-[a-z0-9]{7,9}$/i, "");
  const now = Date.now();
  const cached = cachedSlugMap.get(targetSlug);
  if (cached && now - cached.timestamp < 3000) {
    return cached.data;
  }

  const supabase = getDbClient();

  if (supabase) {
    try {
      const slugFilters = Array.from(
        new Set([targetSlug, cleanSlug, slug, strippedTimestampSlug].filter(Boolean))
      )
        .map((s) => `slug.eq.${s}`)
        .join(",");

      let { data, error } = await supabase
        .from("applications")
        .select(`
          *,
          category:categories(*),
          versions:application_versions(
            *,
            download_sources(*)
          ),
          screenshots(*)
        `)
        .or(slugFilters)
        .limit(1)
        .maybeSingle();

      // If visitor requested clean slug (e.g. com-estrongs-android-pop) but DB row still has a legacy suffix (-my0dfokl)
      if (!data && !error && targetSlug === strippedTimestampSlug) {
        const prefixRes = await supabase
          .from("applications")
          .select(`
            *,
            category:categories(*),
            versions:application_versions(
              *,
              download_sources(*)
            ),
            screenshots(*)
          `)
          .ilike("slug", `${targetSlug}-%`)
          .limit(1)
          .maybeSingle();
        data = prefixRes.data;
        error = prefixRes.error;
      }

      if (!error && data) {
        const latest =
          data.versions?.find((v: any) => v.is_latest) || data.versions?.[0];

        // Fetch original real download count for this app
        const { count: dlCount } = await supabase
          .from("downloads")
          .select("id", { count: "exact", head: true })
          .eq("application_id", data.id);

        const appData: Application = {
          ...data,
          latest_version: latest,
          versions: data.versions,
          downloads_count: dlCount || 0,
        };
        if (data.slug) cachedSlugMap.set(data.slug, { data: appData, timestamp: Date.now() });
        return appData;
      }
    } catch {
      // Fallback
    }
  }

  const app = memoryApps.find(
    (a) => a.slug === targetSlug || a.slug === cleanSlug || a.slug === slug
  );
  return app || null;
}

export async function getApplicationByPackage(packageName: string): Promise<Application | null> {
  const cleanPackage = packageName ? packageName.trim().toLowerCase() : "";
  if (!cleanPackage) return null;

  const supabase = getDbClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("applications")
        .select(`
          *,
          category:categories(*),
          versions:application_versions(
            *,
            download_sources(*)
          ),
          screenshots(*)
        `)
        .ilike("package_name", cleanPackage)
        .limit(1)
        .maybeSingle();

      if (!error && data) {
        const latest =
          data.versions?.find((v: any) => v.is_latest) || data.versions?.[0];
        const appData: Application = {
          ...data,
          latest_version: latest,
          versions: data.versions,
          downloads_count: 0,
        };
        return appData;
      }
    } catch {
      // Fallback
    }
  }

  const app = memoryApps.find(
    (a) => a.package_name?.toLowerCase() === cleanPackage
  );
  return app || null;
}

export async function getApplicationById(id: string): Promise<Application | null> {
  const supabase = getDbClient();

  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("applications")
        .select(`
          *,
          category:categories(*),
          versions:application_versions(
            *,
            download_sources(*)
          ),
          screenshots(*)
        `)
        .eq("id", id)
        .single();

      if (!error && data) {
        const latest =
          data.versions?.find((v: any) => v.is_latest) || data.versions?.[0];

        const { count: dlCount } = await supabase
          .from("downloads")
          .select("id", { count: "exact", head: true })
          .eq("application_id", data.id);

        const appData: Application = {
          ...data,
          latest_version: latest,
          versions: data.versions,
          downloads_count: dlCount || 0,
        };
        if (data.slug) cachedSlugMap.set(data.slug, { data: appData, timestamp: Date.now() });
        return appData;
      }
    } catch {
      // Fallback
    }
  }

  const app = memoryApps.find((a) => a.id === id);
  return app || null;
}

export async function getCategories(): Promise<AppCategory[]> {
  const now = Date.now();
  if (cachedCategories && now - cachedCategories.timestamp < 60000) {
    return cachedCategories.data;
  }

  const supabase = getDbClient();

  if (supabase) {
    try {
      const { data: cats, error } = await supabase
        .from("categories")
        .select("*")
        .eq("is_active", true)
        .order("sort_order", { ascending: true });

      if (!error && cats) {
        // Fetch published app counts per category
        const { data: apps } = await supabase
          .from("applications")
          .select("category_id")
          .eq("status", "published");

        const countsMap: Record<string, number> = {};
        apps?.forEach((a: any) => {
          countsMap[a.category_id] = (countsMap[a.category_id] || 0) + 1;
        });

        const result = cats.map((cat: any) => ({
          ...cat,
          app_count: countsMap[cat.id] || 0,
        }));

        cachedCategories = { data: result, timestamp: now };
        return result;
      }
    } catch {
      // Fallback
    }
  }

  const result = memoryCategories
    .filter((c) => c.is_active)
    .map((cat) => ({
      ...cat,
      app_count: memoryApps.filter(
        (a) => a.category_id === cat.id && a.status === "published"
      ).length,
    }));

  cachedCategories = { data: result, timestamp: now };
  return result;
}

export async function getCategoryBySlug(slug: string): Promise<AppCategory | null> {
  const categories = await getCategories();
  return categories.find((c) => c.slug.toLowerCase() === slug.toLowerCase()) || null;
}

export async function getFeaturedApps(): Promise<Application[]> {
  const { applications } = await getApplications({ featured: true, limit: 4 });
  return applications;
}

export async function getTrendingApps(): Promise<Application[]> {
  return getTrendingAndroidApps(6);
}

/**
 * Retrieves the top trending Android apps ranked by downloads within the last 24 hours.
 * If 24h downloads are tied or 0, ranks by is_trending flag, total downloads, and rating.
 */
export async function getTrendingAndroidApps(limit: number = 10): Promise<Application[]> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const now = new Date();
      const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

      // 1. Query downloads recorded within the last 24 hours
      const { data: recentDownloads } = await supabase
        .from("downloads")
        .select("application_id")
        .gte("downloaded_at", since24h);

      const dl24hMap: Record<string, number> = {};
      if (recentDownloads) {
        recentDownloads.forEach((d: any) => {
          if (d.application_id) {
            dl24hMap[d.application_id] = (dl24hMap[d.application_id] || 0) + 1;
          }
        });
      }

      // 2. Query all published Android applications (excluding platform = 'pc')
      const { data: appsData, error } = await supabase
        .from("applications")
        .select(APP_LIST_SELECT)
        .eq("status", "published")
        .or("platform.eq.android,platform.is.null");

      if (!error && appsData) {
        // 3. Fetch all-time download counts for these apps
        const appIds = appsData.map((a: any) => a.id);
        const totalDlMap: Record<string, number> = {};

        if (appIds.length > 0) {
          const { data: allDls } = await supabase
            .from("downloads")
            .select("application_id")
            .in("application_id", appIds);

          if (allDls) {
            allDls.forEach((d: any) => {
              if (d.application_id) {
                totalDlMap[d.application_id] = (totalDlMap[d.application_id] || 0) + 1;
              }
            });
          }
        }

        const mappedApps: Application[] = appsData
          .filter((item: any) => item.category?.slug !== "pc-software" && item.platform !== "pc")
          .map((item: any) => ({
            ...item,
            downloads_24h: dl24hMap[item.id] || 0,
            downloads_count: totalDlMap[item.id] || 0,
            latest_version:
              item.versions?.find((v: any) => v.is_latest) || item.versions?.[0],
          }));

        // Sort by:
        // 1. Most downloads in last 24 hours (24h velocity)
        // 2. is_trending flag
        // 3. Total all-time downloads
        // 4. Rating
        mappedApps.sort((a, b) => {
          const dl24A = a.downloads_24h || 0;
          const dl24B = b.downloads_24h || 0;
          if (dl24B !== dl24A) return dl24B - dl24A;

          if (b.is_trending && !a.is_trending) return 1;
          if (!b.is_trending && a.is_trending) return -1;

          const totalA = a.downloads_count || 0;
          const totalB = b.downloads_count || 0;
          if (totalB !== totalA) return totalB - totalA;

          return (b.rating || 0) - (a.rating || 0);
        });

        return mappedApps.slice(0, limit);
      }
    } catch (err) {
      console.error("Error in getTrendingAndroidApps:", err);
    }
  }

  // Memory fallback
  const androidApps = memoryApps
    .filter((a) => a.status === "published" && a.platform !== "pc" && a.category?.slug !== "pc-software")
    .map((a) => {
      const now = Date.now();
      const count24h = memoryDownloads.filter(
        (d) => d.application_id === a.id && now - new Date(d.downloaded_at).getTime() <= 86400000
      ).length;
      return { ...a, downloads_24h: count24h };
    })
    .sort((a, b) => (b.downloads_24h || 0) - (a.downloads_24h || 0) || (b.is_trending ? 1 : 0) - (a.is_trending ? 1 : 0));

  return androidApps.slice(0, limit);
}

/**
 * Retrieves the top trending Android Games ranked by 24h downloads, trending flag, and rating.
 */
export async function getTrendingAndroidGames(limit: number = 10): Promise<Application[]> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const now = new Date();
      const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

      const { data: recentDownloads } = await supabase
        .from("downloads")
        .select("application_id")
        .gte("downloaded_at", since24h);

      const dl24hMap: Record<string, number> = {};
      if (recentDownloads) {
        recentDownloads.forEach((d: any) => {
          if (d.application_id) {
            dl24hMap[d.application_id] = (dl24hMap[d.application_id] || 0) + 1;
          }
        });
      }

      // Query published games
      const { data: appsData, error } = await supabase
        .from("applications")
        .select(APP_LIST_SELECT)
        .eq("status", "published")
        .or("platform.eq.android,platform.is.null");

      if (!error && appsData) {
        const gameApps = appsData.filter((item: any) => {
          const catSlug = item.category?.slug?.toLowerCase() || "";
          const catName = item.category?.name?.toLowerCase() || "";
          const appName = item.name?.toLowerCase() || "";
          return (
            catSlug === "games" ||
            catName.includes("game") ||
            appName.includes("mod game") ||
            (item.package_name && item.package_name.includes("game"))
          );
        });

        const appIds = gameApps.map((a: any) => a.id);
        const totalDlMap: Record<string, number> = {};
        if (appIds.length > 0) {
          const { data: allDls } = await supabase
            .from("downloads")
            .select("application_id")
            .in("application_id", appIds);
          if (allDls) {
            allDls.forEach((d: any) => {
              if (d.application_id) totalDlMap[d.application_id] = (totalDlMap[d.application_id] || 0) + 1;
            });
          }
        }

        const mappedGames: Application[] = gameApps.map((item: any) => ({
          ...item,
          downloads_24h: dl24hMap[item.id] || 0,
          downloads_count: totalDlMap[item.id] || 0,
          latest_version: item.versions?.find((v: any) => v.is_latest) || item.versions?.[0],
        }));

        mappedGames.sort((a, b) => {
          const dl24A = a.downloads_24h || 0;
          const dl24B = b.downloads_24h || 0;
          if (dl24B !== dl24A) return dl24B - dl24A;
          if (b.is_trending && !a.is_trending) return 1;
          if (!b.is_trending && a.is_trending) return -1;
          const totalA = a.downloads_count || 0;
          const totalB = b.downloads_count || 0;
          if (totalB !== totalA) return totalB - totalA;
          return (b.rating || 0) - (a.rating || 0);
        });

        return mappedGames.slice(0, limit);
      }
    } catch (err) {
      console.error("Error in getTrendingAndroidGames:", err);
    }
  }

  // Memory fallback
  const gameApps = memoryApps
    .filter((a) => a.status === "published" && (a.category?.slug === "games" || a.name.toLowerCase().includes("game")))
    .map((a) => ({ ...a, downloads_24h: 0 }));
  return gameApps.slice(0, limit);
}

/**
 * Retrieves the top trending PC software ranked by downloads, trending flag, and rating.
 */
export async function getTrendingPCSoftware(limit: number = 10): Promise<Application[]> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const now = new Date();
      const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

      const { data: recentDownloads } = await supabase
        .from("downloads")
        .select("application_id")
        .gte("downloaded_at", since24h);

      const dl24hMap: Record<string, number> = {};
      if (recentDownloads) {
        recentDownloads.forEach((d: any) => {
          if (d.application_id) {
            dl24hMap[d.application_id] = (dl24hMap[d.application_id] || 0) + 1;
          }
        });
      }

      // Query published PC software
      const { data: appsData, error } = await supabase
        .from("applications")
        .select(APP_LIST_SELECT)
        .eq("status", "published");

      if (!error && appsData) {
        const pcApps = appsData.filter(
          (item: any) => item.platform === "pc" || item.category?.slug === "pc-software"
        );

        const appIds = pcApps.map((a: any) => a.id);
        const totalDlMap: Record<string, number> = {};
        if (appIds.length > 0) {
          const { data: allDls } = await supabase
            .from("downloads")
            .select("application_id")
            .in("application_id", appIds);
          if (allDls) {
            allDls.forEach((d: any) => {
              if (d.application_id) totalDlMap[d.application_id] = (totalDlMap[d.application_id] || 0) + 1;
            });
          }
        }

        const mappedPC: Application[] = pcApps.map((item: any) => ({
          ...item,
          downloads_24h: dl24hMap[item.id] || 0,
          downloads_count: totalDlMap[item.id] || 0,
          latest_version: item.versions?.find((v: any) => v.is_latest) || item.versions?.[0],
        }));

        mappedPC.sort((a, b) => {
          const dl24A = a.downloads_24h || 0;
          const dl24B = b.downloads_24h || 0;
          if (dl24B !== dl24A) return dl24B - dl24A;
          if (b.is_trending && !a.is_trending) return 1;
          if (!b.is_trending && a.is_trending) return -1;
          const totalA = a.downloads_count || 0;
          const totalB = b.downloads_count || 0;
          if (totalB !== totalA) return totalB - totalA;
          return (b.rating || 0) - (a.rating || 0);
        });

        return mappedPC.slice(0, limit);
      }
    } catch (err) {
      console.error("Error in getTrendingPCSoftware:", err);
    }
  }

  // Memory fallback
  const pcApps = memoryApps
    .filter((a) => a.status === "published" && (a.platform === "pc" || a.category?.slug === "pc-software"))
    .map((a) => ({ ...a, downloads_24h: 0 }));
  return pcApps.slice(0, limit);
}

export async function getLatestReleases(): Promise<Application[]> {
  const { applications } = await getApplications({ limit: 6, sortBy: "newest" });
  return applications;
}

export async function getRecentlyUpdated(): Promise<Application[]> {
  const { applications } = await getApplications({ limit: 6 });
  return [...applications].sort(
    (a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
  );
}

export async function getSiteStats() {
  const now = Date.now();
  if (cachedStats && now - cachedStats.timestamp < 30000) {
    return cachedStats.data;
  }

  const fetchStats = unstable_cache(
    async () => {
      const supabase = getDbClient();

      if (supabase) {
        try {
          const [pubAppsCount, draftAppsCount, catsCount, dlsCount] = await Promise.all([
            supabase.from("applications").select("id", { count: "exact", head: true }).eq("status", "published"),
            supabase.from("applications").select("id", { count: "exact", head: true }).eq("status", "draft"),
            supabase.from("categories").select("id", { count: "exact", head: true }).eq("is_active", true),
            supabase.from("downloads").select("id", { count: "exact", head: true }),
          ]);

          const publishedApps = pubAppsCount.count || 0;
          const draftApps = draftAppsCount.count || 0;
          const totalApps = publishedApps + draftApps;
          const totalCategories = catsCount.count || 0;
          const totalDownloads = dlsCount.count || 0;

          return {
            totalApps,
            publishedApps,
            draftApps,
            totalDownloads,
            totalCategories,
            recentUpdates: publishedApps,
          };
        } catch {
          // Fallback
        }
      }

      const publishedApps = memoryApps.filter((a) => a.status === "published").length;
      const draftApps = memoryApps.filter((a) => a.status === "draft").length;

      return {
        totalApps: publishedApps + draftApps,
        publishedApps,
        draftApps,
        totalDownloads: memoryDownloads.length,
        totalCategories: memoryCategories.filter((c) => c.is_active).length,
        recentUpdates: publishedApps,
      };
    },
    ["admin-site-stats"],
    { revalidate: 30, tags: ["admin-db"] }
  );

  const result = await fetchStats();
  cachedStats = { data: result, timestamp: now };
  return result;
}

export async function getAdminAppsList(limit: number = 1000): Promise<Application[]> {
  const cacheKey = `admin_apps_list_${limit}`;
  const now = Date.now();
  const cached = cachedAppsMap.get(cacheKey);
  if (cached && now - cached.timestamp < 15000) {
    return cached.data.applications;
  }

  const fetchList = unstable_cache(
    async (lim: number) => {
      const supabase = getDbClient();
      if (supabase) {
        try {
          const { data, error } = await supabase
            .from("applications")
            .select(
              "id, name, slug, package_name, developer, category_id, platform, icon_url, is_featured, is_trending, status, created_at, updated_at, category:categories(id, name, slug), versions:application_versions(id, version_name, version_code, is_latest, created_at)"
            )
            .order("created_at", { ascending: false })
            .range(0, Math.max(0, lim - 1));

          if (!error && data) {
            return data.map((item: any) => ({
              ...item,
              downloads_count: 0,
              latest_version:
                item.versions?.find((v: any) => v.is_latest) || item.versions?.[0],
            })) as Application[];
          }
        } catch {
          // Fallback
        }
      }
      return memoryApps.slice(0, lim);
    },
    ["admin-apps-list"],
    { revalidate: 30, tags: ["admin-db"] }
  );

  const apps = await fetchList(limit);
  cachedAppsMap.set(cacheKey, {
    data: { applications: apps, total: apps.length },
    timestamp: now,
  });
  return apps;
}

export async function getAdminTopApps(limit: number = 5): Promise<Application[]> {
  const now = Date.now();
  if (cachedAdminTopApps && now - cachedAdminTopApps.timestamp < 30000) {
    return cachedAdminTopApps.data.slice(0, limit);
  }

  const fetchTop = unstable_cache(
    async (lim: number) => {
      const supabase = getDbClient();
      if (supabase) {
        try {
          const { data, error } = await supabase
            .from("applications")
            .select("id, name, status, icon_url, category:categories(name)")
            .order("created_at", { ascending: false })
            .limit(lim);

          if (!error && data) {
            const counts = await Promise.all(
              data.map((app: any) =>
                supabase
                  .from("downloads")
                  .select("id", { count: "exact", head: true })
                  .eq("application_id", app.id)
                  .then((res: any) => res.count || 0)
                  .catch(() => 0)
              )
            );

            return data.map((item: any, idx: number) => ({
              ...item,
              downloads_count: counts[idx] || 0,
            })) as Application[];
          }
        } catch {
          // Fallback
        }
      }
      return memoryApps.slice(0, lim);
    },
    ["admin-top-apps"],
    { revalidate: 30, tags: ["admin-db"] }
  );

  const apps = await fetchTop(limit);
  cachedAdminTopApps = { data: apps, timestamp: now };
  return apps;
}

export async function getAnalyticsChartData(days: number = 30) {
  const nowMs = Date.now();
  const cached = cachedChartMap.get(days);
  if (cached && nowMs - cached.timestamp < 60000) {
    return cached.data;
  }

  const points: { date: string; downloads: number }[] = [];
  const now = new Date();
  const stepDays = days <= 7 ? 1 : days <= 30 ? 4 : 15;
  const numSteps = Math.ceil(days / stepDays);

  const supabase = getDbClient();
  let dbDownloads: any[] = [];
  if (supabase) {
    try {
      const sinceDate = new Date(now.getTime() - days * 86400000).toISOString();
      const { data } = await supabase
        .from("downloads")
        .select("downloaded_at")
        .gte("downloaded_at", sinceDate);
      if (data) {
        dbDownloads = data;
      }
    } catch {
      // Fallback
    }
  }

  for (let i = numSteps - 1; i >= 0; i--) {
    const stepStart = new Date(now.getTime() - (i + 1) * stepDays * 86400000);
    const stepEnd = new Date(now.getTime() - i * stepDays * 86400000);
    const dateLabel = stepEnd.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });

    const count = dbDownloads.filter((d: any) => {
      const t = new Date(d.downloaded_at).getTime();
      return t >= stepStart.getTime() && t <= stepEnd.getTime();
    }).length;

    points.push({
      date: dateLabel,
      downloads: count,
    });
  }

  cachedChartMap.set(days, { data: points, timestamp: nowMs });
  return points;
}

// ==========================================
// ADMIN MUTATIONS (SAVED DIRECTLY TO DATABASE)
// ==========================================

const VALID_DOWNLOAD_TYPES = new Set(["upload", "external"]);
const VALID_HOSTING_PROVIDERS = new Set([
  "mediafire",
  "google_drive",
  "dropbox",
  "mega",
  "telegram",
  "custom",
  "cloudflare_r2",
  "supabase_storage",
]);

function sanitizeAppPayload(data: any) {
  const sanitized = { ...data };

  // Guarantee non-null required strings for applications table
  if (!sanitized.name) sanitized.name = "Untitled App";
  if (!sanitized.slug) sanitized.slug = `app-${Date.now()}`;
  if (!sanitized.package_name) sanitized.package_name = `com.awtmods.${sanitized.slug.replace(/[^a-z0-9]/gi, ".")}`;
  if (!sanitized.developer) sanitized.developer = "Aadith C V";
  if (!sanitized.short_description) {
    sanitized.short_description = `Download ${sanitized.name} with premium features unlocked for Android.`;
  }
  if (!sanitized.description) {
    sanitized.description = `### Overview\n${sanitized.name} is available for download with premium mod features unlocked.`;
  }
  if (!sanitized.icon_url) sanitized.icon_url = "/icons/default-app.png";
  if (!sanitized.android_requirement) sanitized.android_requirement = "Android 7.0+";
  if (!sanitized.status) sanitized.status = "published";

  // Sanitize version & download sources if present
  if (sanitized.version) {
    const v = { ...sanitized.version };
    if (!v.version_name) v.version_name = "v1.0.0";
    if (!v.version_code) v.version_code = 1;
    if (!v.file_size) v.file_size = "Varies with device";
    if (!v.android_requirement) v.android_requirement = sanitized.android_requirement || "Android 7.0+";

    if (Array.isArray(v.download_sources)) {
      v.download_sources = v.download_sources.map((src: any, index: number) => {
        let download_type = src.download_type;
        if (!VALID_DOWNLOAD_TYPES.has(download_type)) {
          download_type = "external";
        }
        let hosting_provider = src.hosting_provider;
        if (!VALID_HOSTING_PROVIDERS.has(hosting_provider)) {
          hosting_provider = "mediafire";
        }
        return {
          ...src,
          download_type,
          hosting_provider,
          download_url: src.download_url || "https://www.mediafire.com",
          mirror_name: src.mirror_name || (hosting_provider === "mediafire" ? "MediaFire Fast CDN" : "Primary Mirror"),
          is_primary: index === 0 ? true : !!src.is_primary,
          is_active: src.is_active !== false,
        };
      });
    }

    sanitized.version = v;
  }

  // Sanitize screenshots array
  if (Array.isArray(sanitized.screenshots)) {
    sanitized.screenshots = sanitized.screenshots
      .map((s: any) => (typeof s === "string" ? s : s?.image_url))
      .filter((url: any) => typeof url === "string" && url.trim().length > 0);
  }

  return sanitized;
}

export async function createApplication(
  data: Partial<Application> & { version?: any }
): Promise<Application> {
  invalidateDbCache();
  const supabase = getDbClient();
  const sanitized = sanitizeAppPayload(data);

  if (supabase) {
    try {
      const { data: result, error } = await supabase.rpc(
        "admin_save_application",
        {
          p_app: sanitized,
        }
      );

      if (!error && result?.success && result?.app) {
        // Fetch full application with nested relations (versions, mirrors, screenshots)
        const fullApp = await getApplicationById(result.app.id);
        const finalApp = fullApp || result.app;
        memoryApps.unshift(finalApp);
        return finalApp;
      }
      if (error) {
        console.error("Supabase RPC admin_save_application error:", error);
      }
    } catch (rpcErr) {
      console.error("createApplication RPC call exception:", rpcErr);
    }
  }

  // Memory fallback if DB is not reachable
  const newId = `app-${Date.now()}`;
  const category =
    memoryCategories.find((c) => c.id === sanitized.category_id) || memoryCategories[0];

  const newVersion: ApplicationVersion = {
    id: `ver-${Date.now()}`,
    application_id: newId,
    version_name: sanitized.version?.version_name || "v1.0.0",
    version_code: sanitized.version?.version_code || 1,
    file_size: sanitized.version?.file_size || "Varies with device",
    architecture: sanitized.version?.architecture || "arm64-v8a",
    android_requirement: sanitized.version?.android_requirement || "Android 7.0+",
    sha256: sanitized.version?.sha256 || null,
    release_notes: sanitized.version?.release_notes || "Initial release",
    is_latest: true,
    status: "published",
    created_at: new Date().toISOString(),
    download_sources: sanitized.version?.download_sources || [],
  };

  const newApp: Application = {
    id: newId,
    name: sanitized.name || "Untitled App",
    slug: sanitized.slug || `app-${Date.now()}`,
    package_name: sanitized.package_name || "com.awtmods.app",
    developer: sanitized.developer || "Aadith C V",
    category_id: category.id,
    category,
    short_description: sanitized.short_description || "",
    description: sanitized.description || "",
    icon_url: sanitized.icon_url || "/icons/default-app.png",
    banner_url: sanitized.banner_url || null,
    android_requirement: sanitized.android_requirement || "Android 7.0+",
    is_featured: !!sanitized.is_featured,
    is_trending: !!sanitized.is_trending,
    status: sanitized.status || "published",
    rating: 0,
    reviews_count: 0,
    downloads_count: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    latest_version: newVersion,
    versions: [newVersion],
    screenshots: (sanitized.screenshots as any) || [],
    mod_features: sanitized.mod_features || [],
  };

  memoryApps.unshift(newApp);
  return newApp;
}

export async function updateApplication(
  id: string,
  updates: Partial<Application> & { version?: any; screenshots?: any }
): Promise<Application | null> {
  invalidateDbCache();
  const supabase = getDbClient();
  const sanitized = sanitizeAppPayload({ id, ...updates });

  if (supabase) {
    try {
      const { data: result, error } = await supabase.rpc(
        "admin_save_application",
        {
          p_app: sanitized,
        }
      );

      if (!error && result?.success && result?.app) {
        await supabase
          .from("applications")
          .update({ updated_at: new Date().toISOString() })
          .eq("id", id);
        const fullApp = await getApplicationById(id);
        return fullApp || result.app;
      }

      // If simple update and RPC returned error, fallback to direct table update
      const { version, screenshots, category, latest_version, versions, ...appFields } = updates as any;
      if (Object.keys(appFields).length > 0) {
        const { data: directData, error: directErr } = await supabase
          .from("applications")
          .update({ ...appFields, updated_at: new Date().toISOString() })
          .eq("id", id)
          .select()
          .single();

        if (!directErr && directData) {
          return directData;
        }
      }
    } catch (err) {
      console.error("updateApplication error:", err);
    }
  }

  const index = memoryApps.findIndex((a) => a.id === id);
  if (index === -1) return null;

  const current = memoryApps[index];
  const updated: Application = {
    ...current,
    ...updates,
    updated_at: new Date().toISOString(),
  };

  memoryApps[index] = updated;
  return updated;
}

export async function deleteApplication(id: string): Promise<boolean> {
  invalidateDbCache();
  const supabase = getDbClient();

  if (supabase) {
    try {
      const { data, error } = await supabase.rpc("admin_delete_application", {
        p_app_id: id,
      });

      if (!error && data) {
        memoryApps = memoryApps.filter((a) => a.id !== id);
        return true;
      }
    } catch (err) {
      console.error("deleteApplication error:", err);
    }
  }

  const initialLen = memoryApps.length;
  memoryApps = memoryApps.filter((a) => a.id !== id);
  return memoryApps.length < initialLen;
}

export async function addApplicationVersion(
  appId: string,
  versionData: Partial<ApplicationVersion>
): Promise<ApplicationVersion | null> {
  invalidateDbCache();
  const supabase = getDbClient();

  if (supabase) {
    try {
      // Mark existing versions as not latest
      await supabase
        .from("application_versions")
        .update({ is_latest: false })
        .eq("application_id", appId);

      const { data: ver, error } = await supabase
        .from("application_versions")
        .insert({
          application_id: appId,
          version_name: versionData.version_name || "v1.0.0",
          version_code: versionData.version_code || 1,
          file_size: versionData.file_size || "Varies with device",
          architecture: versionData.architecture || "arm64-v8a",
          android_requirement: versionData.android_requirement || "Android 7.0+",
          sha256: versionData.sha256 || null,
          release_notes: versionData.release_notes || "",
          is_latest: versionData.is_latest ?? true,
          status: versionData.status || "published",
        })
        .select()
        .single();

      if (!error && ver) {
        return ver;
      }
    } catch (err) {
      console.error("addApplicationVersion error:", err);
    }
  }

  return null;
}

export async function setLatestApplicationVersion(
  appId: string,
  versionId: string
): Promise<boolean> {
  invalidateDbCache();
  const supabase = getDbClient();

  if (supabase) {
    try {
      // 1. Mark all versions for this app as not latest
      await supabase
        .from("application_versions")
        .update({ is_latest: false })
        .eq("application_id", appId);

      // 2. Mark target version as latest
      const { error } = await supabase
        .from("application_versions")
        .update({ is_latest: true })
        .eq("id", versionId);

      if (!error) {
        return true;
      }
    } catch (err) {
      console.error("setLatestApplicationVersion error:", err);
    }
  }

  return false;
}

export async function recordDownload(params: {
  application_id: string;
  version_id: string;
  download_source_id?: string;
  event_type?: "initiated" | "completed" | "mirror_click";
}): Promise<boolean> {
  const supabase = getDbClient();

  if (supabase) {
    try {
      await supabase.from("downloads").insert({
        application_id: params.application_id,
        version_id: params.version_id,
        download_source_id: params.download_source_id,
        event_type: params.event_type || "initiated",
      });
      return true;
    } catch {
      // Fallback
    }
  }

  const event: DownloadEvent = {
    id: `dl-${Date.now()}`,
    application_id: params.application_id,
    version_id: params.version_id,
    download_source_id: params.download_source_id,
    event_type: params.event_type || "initiated",
    downloaded_at: new Date().toISOString(),
  };

  memoryDownloads.push(event);
  return true;
}

export async function submitReport(report: {
  application_id?: string | null;
  report_type: any;
  email?: string | null;
  message: string;
}): Promise<UserReport> {
  const supabase = getDbClient();

  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("reports")
        .insert({
          application_id: report.application_id || null,
          report_type: report.report_type,
          email: report.email || null,
          message: report.message,
          status: "pending",
        })
        .select()
        .single();

      if (!error && data) {
        return data;
      }
    } catch {
      // Fallback
    }
  }

  const newReport: UserReport = {
    id: `rep-${Date.now()}`,
    application_id: report.application_id,
    report_type: report.report_type,
    email: report.email,
    message: report.message,
    status: "pending",
    created_at: new Date().toISOString(),
  };

  memoryReports.unshift(newReport);
  return newReport;
}

export async function getReports(status?: string): Promise<UserReport[]> {
  const supabase = getDbClient();

  if (supabase) {
    try {
      let query = supabase.from("reports").select("*, application:applications(name)");
      if (status && status !== "all") {
        query = query.eq("status", status);
      }
      query = query.order("created_at", { ascending: false });

      const { data, error } = await query;
      if (!error && data) {
        return data.map((r: any) => ({
          ...r,
          application_name: r.application?.name,
        }));
      }
    } catch {
      // Fallback
    }
  }

  if (status && status !== "all") {
    return memoryReports.filter((r) => r.status === status);
  }
  return memoryReports;
}

export async function updateReportStatus(
  id: string,
  status: "pending" | "resolved" | "dismissed"
): Promise<boolean> {
  const supabase = getDbClient();

  if (supabase) {
    try {
      const { error } = await supabase
        .from("reports")
        .update({ status })
        .eq("id", id);
      if (!error) return true;
    } catch {
      // Fallback
    }
  }

  const r = memoryReports.find((rep) => rep.id === id);
  if (r) {
    r.status = status;
    return true;
  }
  return false;
}

export async function getSiteSettings(): Promise<SiteSettings> {
  const now = Date.now();
  if (cachedSettings && now - cachedSettings.timestamp < 60000) {
    return cachedSettings.data;
  }

  const supabase = getDbClient();

  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("site_settings")
        .select("setting_key, setting_value")
        .not("setting_key", "in", [
          "radar_engine_full_state",
          "playstore_radar_state",
          "telegram_vip_users",
          "telegram_scheduled_posts",
          "community_mod_requests",
          "telegram_processed_updates",
          "telegram_vip_auto_delete_queue",
        ]);
      if (!error && data && data.length > 0) {
        const settingsObj: any = { ...initialSiteSettings };
        data.forEach((row: any) => {
          settingsObj[row.setting_key] = row.setting_value;
        });
        if (!settingsObj.telegramBotToken && process.env.TELEGRAM_BOT_TOKEN) {
          settingsObj.telegramBotToken = process.env.TELEGRAM_BOT_TOKEN;
        }
        cachedSettings = { data: settingsObj, timestamp: now };
        return settingsObj;
      }
    } catch {
      // Fallback (do not poison cache on transient Supabase error)
    }
  }

  return memorySettings;
}

export async function updateSiteSettings(
  updates: Partial<SiteSettings>
): Promise<SiteSettings> {
  invalidateDbCache();

  // Never overwrite existing secret tokens with empty strings when saving other settings
  const safeUpdates: Partial<SiteSettings> = { ...updates };
  if (safeUpdates.telegramBotToken === "") delete safeUpdates.telegramBotToken;
  if (safeUpdates.telegramUserApiHash === "") delete safeUpdates.telegramUserApiHash;
  if (safeUpdates.telegramUserSessionString === "") delete safeUpdates.telegramUserSessionString;

  // Optimistically synchronize in-memory settings & cache immediately
  memorySettings = {
    ...memorySettings,
    ...safeUpdates,
  };
  cachedSettings = { data: memorySettings, timestamp: Date.now() };

  const supabase = getDbClient();

  if (supabase) {
    try {
      const rows = Object.entries(safeUpdates).map(([key, value]) => ({
        setting_key: key,
        setting_value: value,
      }));

      if (rows.length > 0) {
        // High-speed single batch upsert (1 network trip instead of 25 sequential trips)
        await supabase
          .from("site_settings")
          .upsert(rows, { onConflict: "setting_key" });
      }
    } catch (err) {
      console.error("updateSiteSettings batch upsert error:", err);
    }
  }

  return memorySettings;
}

// ==========================================
// APPLICATION REVIEWS & RATINGS
// ==========================================

export async function getApplicationReviews(
  applicationId: string
): Promise<ApplicationReview[]> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("application_reviews")
        .select("*")
        .eq("application_id", applicationId)
        .order("created_at", { ascending: false });

      if (!error && data) {
        return data as ApplicationReview[];
      }
    } catch (err) {
      console.error("getApplicationReviews error:", err);
    }
  }
  return [];
}

// ==========================================
// COMMUNITY MOD REQUESTS ENGINE
// ==========================================

let memoryModRequests: import("./types").ModRequest[] = [];

export async function getModRequests(): Promise<import("./types").ModRequest[]> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from("site_settings")
        .select("setting_value")
        .eq("setting_key", "community_mod_requests")
        .maybeSingle();

      if (!error && data?.setting_value) {
        if (Array.isArray(data.setting_value)) {
          memoryModRequests = data.setting_value;
          return data.setting_value as import("./types").ModRequest[];
        }
        if (typeof data.setting_value === "string") {
          try {
            const parsed = JSON.parse(data.setting_value);
            if (Array.isArray(parsed)) {
              memoryModRequests = parsed;
              return parsed as import("./types").ModRequest[];
            }
          } catch { }
        }
      }
    } catch {
      // Fallback
    }
  }
  return memoryModRequests;
}

export async function createModRequest(newReq: {
  app_name: string;
  package_name?: string;
  features_requested: string;
  requester_name?: string;
}): Promise<import("./types").ModRequest> {
  const allRequests = await getModRequests();
  const created: import("./types").ModRequest = {
    id: `req-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    app_name: newReq.app_name.trim(),
    package_name: newReq.package_name?.trim() || undefined,
    features_requested: newReq.features_requested.trim(),
    requester_name: newReq.requester_name?.trim() || "Community Member",
    upvotes: 1,
    status: "pending",
    created_at: new Date().toISOString(),
  };

  const updatedList = [created, ...allRequests];
  memoryModRequests = updatedList;

  const supabase = getDbClient();
  if (supabase) {
    try {
      await supabase
        .from("site_settings")
        .upsert(
          {
            setting_key: "community_mod_requests",
            setting_value: updatedList,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );
    } catch (err) {
      console.error("createModRequest error:", err);
    }
  }

  // Instant notification to Admin in Telegram
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const adminChatId = settings.telegramAdminChatId || 1343548529;
    if (token && adminChatId) {
      fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          text: (
            `🙋‍♂️ <b>New Community MOD Request!</b>\n\n` +
            `📱 <b>App:</b> <code>${created.app_name}</code>\n` +
            `👤 <b>Requester:</b> ${created.requester_name}\n` +
            `📝 <b>Features:</b> ${created.features_requested}\n\n` +
            `⚡ Review &amp; approve in the <a href="https://www.awtmods.in/admin/requests">AWTMods Admin Panel</a>`
          ),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        }),
      }).catch(() => { });
    }
  } catch { }

  try {
    const { revalidatePath } = await import("next/cache");
    revalidatePath("/requests");
    revalidatePath("/admin/requests");
  } catch { }

  return created;
}

export async function upvoteModRequest(id: string): Promise<number> {
  const allRequests = await getModRequests();
  let newUpvotes = 1;
  const updatedList = allRequests.map((r) => {
    if (r.id === id) {
      newUpvotes = (r.upvotes || 0) + 1;
      return { ...r, upvotes: newUpvotes };
    }
    return r;
  });
  memoryModRequests = updatedList;

  const supabase = getDbClient();
  if (supabase) {
    try {
      await supabase
        .from("site_settings")
        .upsert(
          {
            setting_key: "community_mod_requests",
            setting_value: updatedList,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );
    } catch (err) {
      console.error("upvoteModRequest error:", err);
    }
  }

  try {
    const { revalidatePath } = await import("next/cache");
    revalidatePath("/requests");
    revalidatePath("/admin/requests");
  } catch { }

  return newUpvotes;
}

export async function updateModRequestStatus(
  id: string,
  status: import("./types").ModRequestStatus,
  completedAppSlug?: string
): Promise<boolean> {
  const allRequests = await getModRequests();
  const updatedList = allRequests.map((r) => {
    if (r.id === id) {
      return {
        ...r,
        status,
        ...(completedAppSlug ? { completed_app_slug: completedAppSlug } : {}),
      };
    }
    return r;
  });
  memoryModRequests = updatedList;

  const supabase = getDbClient();
  if (supabase) {
    try {
      const { error } = await supabase
        .from("site_settings")
        .upsert(
          {
            setting_key: "community_mod_requests",
            setting_value: updatedList,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );

      try {
        const { revalidatePath } = await import("next/cache");
        revalidatePath("/requests");
        revalidatePath("/admin/requests");
      } catch { }

      return !error;
    } catch (err) {
      console.error("updateModRequestStatus error:", err);
    }
  }

  return false;
}

export async function autoCompleteMatchingRequests(
  appName: string,
  packageName: string | undefined,
  completedAppSlug: string
): Promise<number> {
  const allRequests = await getModRequests();
  const cleanApp = appName
    .toLowerCase()
    .replace(/\b(mod|apk|premium|unlocked|pro|vip|pre-activated|for pc|mac)\b/gi, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const cleanPkg = (packageName || "").trim().toLowerCase();

  let matchedCount = 0;
  const updatedList = allRequests.map((r) => {
    if (r.status === "completed") return r;
    const reqPkg = (r.package_name || "").trim().toLowerCase();
    const cleanReq = (r.app_name || "")
      .toLowerCase()
      .replace(/\b(mod|apk|premium|unlocked|pro|vip)\b/gi, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

    const pkgMatches = Boolean(cleanPkg && reqPkg && cleanPkg === reqPkg);
    const nameMatches =
      cleanReq.length >= 3 &&
      cleanApp.length >= 3 &&
      (cleanApp === cleanReq || cleanApp.includes(cleanReq) || cleanReq.includes(cleanApp));

    if (pkgMatches || nameMatches) {
      matchedCount++;
      return {
        ...r,
        status: "completed" as const,
        completed_app_slug: completedAppSlug,
      };
    }
    return r;
  });

  if (matchedCount === 0) return 0;
  memoryModRequests = updatedList;

  const supabase = getDbClient();
  if (supabase) {
    try {
      await supabase
        .from("site_settings")
        .upsert(
          {
            setting_key: "community_mod_requests",
            setting_value: updatedList,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );
      try {
        const { revalidatePath } = await import("next/cache");
        revalidatePath("/requests");
        revalidatePath("/admin/requests");
      } catch {}
    } catch (err) {
      console.error("autoCompleteMatchingRequests error:", err);
    }
  }
  return matchedCount;
}

export async function deleteModRequest(id: string): Promise<boolean> {
  const allRequests = await getModRequests();
  const updatedList = allRequests.filter((r) => r.id !== id);
  memoryModRequests = updatedList;

  const supabase = getDbClient();
  if (supabase) {
    try {
      const { error } = await supabase
        .from("site_settings")
        .upsert(
          {
            setting_key: "community_mod_requests",
            setting_value: updatedList,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );

      try {
        const { revalidatePath } = await import("next/cache");
        revalidatePath("/requests");
        revalidatePath("/admin/requests");
      } catch { }

      return !error;
    } catch (err) {
      console.error("deleteModRequest error:", err);
    }
  }

  return false;
}


export async function createApplicationReview(data: {
  applicationId: string;
  userName: string;
  rating: number;
  comment: string;
}): Promise<ApplicationReview | null> {
  const supabase = getDbClient();
  if (supabase) {
    try {
      const { data: inserted, error } = await supabase
        .from("application_reviews")
        .insert({
          application_id: data.applicationId,
          user_name: data.userName.trim(),
          rating: data.rating,
          comment: data.comment.trim(),
        })
        .select()
        .single();

      if (!error && inserted) {
        return inserted as ApplicationReview;
      }
      if (error) {
        console.error("createApplicationReview error:", error);
      }
    } catch (err) {
      console.error("createApplicationReview exception:", err);
    }
  }
  return null;
}
