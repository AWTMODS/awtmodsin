import { NextResponse } from "next/server";
import { checkPlayStoreUpdates } from "@/lib/playstore-radar";
import { processDueScheduledPosts } from "@/lib/telegram-scheduler";
import { checkAndSendVipExpiryReminders, processDueVipAutoDeletes } from "@/lib/telegram-vip";
import { checkCompetitorModReleases } from "@/lib/competitor-radar";
import { getInfraRoutingState, listConfiguredProviders, syncDatabases } from "@/lib/db-infra";
import { getSiteSettings } from "@/lib/db";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 60;

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const limit = searchParams.get("limit") ? parseInt(searchParams.get("limit")!, 10) : 40;

    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || "";

    // 1. Process Due Scheduled Channel Posts
    const scheduledRes = await processDueScheduledPosts().catch((err) => ({
      executed: 0,
      results: [],
      error: err.message,
    }));

    // 2. Process VIP Expiry Reminders (3 days prior) & Auto-Delete expired VIP APK messages
    const [expiryRes] = await Promise.all([
      checkAndSendVipExpiryReminders(token).catch((err) => ({
        notifiedCount: 0,
        users: [],
        error: err.message,
      })),
      processDueVipAutoDeletes(token).catch(() => 0),
    ]);

    // 3. Competitor Mod Radar (only runs if enabled in Admin Panel)
    const competitorRes = await checkCompetitorModReleases({
      limit: 15,
      notifyTelegram: true,
    }).catch((err) => ({
      enabled: false,
      scanned: 0,
      alertsFound: 0,
      alerts: [],
      error: err.message,
    }));

    // 4. Play Store Version Radar
    const radarResult = await checkPlayStoreUpdates({
      limit,
      notifyTelegram: true,
    });

    // 5. Auto-sync active DB to healthy standby servers (at most once every 6 hours unless ?sync=1)
    let dbSyncResult: any = null;
    try {
      const forceSync = searchParams.get("sync") === "1";
      const routing = await getInfraRoutingState();
      const lastSyncMs = routing.lastSyncAt ? new Date(routing.lastSyncAt).getTime() : 0;
      const syncDue = forceSync || !lastSyncMs || Date.now() - lastSyncMs >= 6 * 60 * 60 * 1000;
      if (syncDue) {
        const targets = listConfiguredProviders().filter((p) => p.id !== routing.activeProvider && p.configured);
        const results: Record<string, any> = {};
        for (const t of targets) {
          if (t.id === "tertiary" || t.id === "prisma") {
            results[t.id] = await syncDatabases(routing.activeProvider, t.id).catch(() => null);
          }
        }
        dbSyncResult = Object.keys(results).length > 0 ? results : null;
      } else {
        dbSyncResult = { skipped: true, reason: "Synced within last 6 hours" };
      }
    } catch {}

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      scheduledPosts: scheduledRes,
      vipExpiryReminders: expiryRes,
      competitorRadar: competitorRes,
      playStoreRadar: radarResult,
      dbSyncResult,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "Cron scan failed" }, { status: 500 });
  }
}
