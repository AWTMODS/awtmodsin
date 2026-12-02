import { NextResponse } from "next/server";
import { getDbClient } from "@/lib/db";

export const dynamic = "force-dynamic";

interface SuggestCacheEntry {
  data: any[];
  ts: number;
}

const suggestCache = new Map<string, SuggestCacheEntry>();

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawQ = (searchParams.get("q") || "").trim();
    const categorySlug = (searchParams.get("category") || "").trim();
    const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 8, 1), 12);

    if (!rawQ) {
      return NextResponse.json({ suggestions: [] });
    }

    const q = rawQ.replace(/[,%()]/g, " ").trim();
    if (!q) {
      return NextResponse.json({ suggestions: [] });
    }

    const cacheKey = `${q.toLowerCase()}|${categorySlug.toLowerCase()}|${limit}`;
    const cached = suggestCache.get(cacheKey);
    const now = Date.now();
    if (cached && now - cached.ts < 30_000) {
      return NextResponse.json(
        { suggestions: cached.data },
        { headers: { "Cache-Control": "public, max-age=15, stale-while-revalidate=30" } }
      );
    }

    const supabase = getDbClient();
    if (!supabase) {
      return NextResponse.json({ suggestions: [] });
    }

    let query = supabase
      .from("applications")
      .select(
        "id, name, slug, package_name, developer, icon_url, platform, category:categories(name, slug), versions:application_versions(version_name, is_latest, version_code)"
      )
      .eq("status", "published")
      .or(`name.ilike.%${q}%,package_name.ilike.%${q}%,developer.ilike.%${q}%`)
      .limit(25);

    if (categorySlug) {
      const { data: cat } = await supabase
        .from("categories")
        .select("id")
        .eq("slug", categorySlug)
        .maybeSingle();
      if (cat?.id) {
        query = query.eq("category_id", cat.id);
      }
    }

    const { data, error } = await query;
    if (error || !Array.isArray(data)) {
      return NextResponse.json({ suggestions: [] });
    }

    const qLower = q.toLowerCase();
    const ranked = [...data]
      .sort((a: any, b: any) => {
        const aName = String(a?.name || "").toLowerCase();
        const bName = String(b?.name || "").toLowerCase();
        const aStarts = aName.startsWith(qLower) ? 0 : aName.includes(qLower) ? 1 : 2;
        const bStarts = bName.startsWith(qLower) ? 0 : bName.includes(qLower) ? 1 : 2;
        if (aStarts !== bStarts) return aStarts - bStarts;
        return aName.localeCompare(bName);
      })
      .slice(0, limit)
      .map((app: any) => {
        const versions = Array.isArray(app.versions) ? app.versions : [];
        const latestVer =
          versions.find((v: any) => v?.is_latest) ||
          [...versions].sort((a: any, b: any) => (b?.version_code || 0) - (a?.version_code || 0))[0];

        return {
          id: app.id,
          name: app.name,
          slug: app.slug,
          package_name: app.package_name || null,
          developer: app.developer || null,
          icon_url: app.icon_url || null,
          platform: app.platform || "android",
          category_name: app.category?.name || null,
          version_name: latestVer?.version_name || null,
        };
      });

    if (suggestCache.size > 200) suggestCache.clear();
    suggestCache.set(cacheKey, { data: ranked, ts: now });

    return NextResponse.json(
      { suggestions: ranked },
      { headers: { "Cache-Control": "public, max-age=15, stale-while-revalidate=30" } }
    );
  } catch {
    return NextResponse.json({ suggestions: [] });
  }
}
