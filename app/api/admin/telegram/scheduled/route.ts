import { NextResponse } from "next/server";
import {
  getScheduledPosts,
  saveScheduledPosts,
  cancelScheduledPost,
} from "@/lib/telegram-scheduler";
import { getApplicationById, getSiteSettings, updateSiteSettings } from "@/lib/db";
import { broadcastToTelegram } from "@/lib/telegram-broadcast";
import { getSubscribersForApp } from "@/lib/telegram-vip";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  try {
    const [posts, settings] = await Promise.all([
      getScheduledPosts(),
      getSiteSettings().catch(() => null),
    ]);
    return NextResponse.json({
      success: true,
      posts,
      gapMinutes: settings?.telegramScheduleGapMinutes ?? 60,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to load scheduled posts" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { action, postId, appId, scheduledFor, gapMinutes } = body as {
      action: "publish_now" | "cancel" | "reschedule" | "reschedule_all" | "clear_overdue";
      postId?: string;
      appId?: string;
      scheduledFor?: string;
      gapMinutes?: number;
    };

    if (!action) {
      return NextResponse.json({ error: "Missing action" }, { status: 400 });
    }

    if (action === "clear_overdue") {
      const allPosts = await getScheduledPosts();
      const now = Date.now();
      let clearedCount = 0;
      const updated = allPosts.map((p) => {
        if (p.status === "pending" && new Date(p.scheduledFor).getTime() <= now) {
          clearedCount++;
          return { ...p, status: "published" as const };
        }
        return p;
      });
      if (clearedCount > 0) {
        await saveScheduledPosts(updated);
      }
      return NextResponse.json({
        success: true,
        posts: updated,
        clearedCount,
      });
    }

    if (action === "reschedule_all") {
      const gap = Math.max(1, Math.min(1440, Math.round(Number(gapMinutes) || 60)));
      await updateSiteSettings({ telegramScheduleGapMinutes: gap });

      const allPosts = await getScheduledPosts();
      const pending = allPosts
        .filter((p) => p.status === "pending")
        .sort((a, b) => new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime());

      if (pending.length === 0) {
        return NextResponse.json({ success: true, posts: allPosts, gapMinutes: gap, rescheduledCount: 0 });
      }

      const firstMs = new Date(pending[0].scheduledFor).getTime();
      const startMs = Number.isFinite(firstMs) && firstMs > Date.now() + 60_000
        ? firstMs
        : Date.now() + gap * 60_000;

      const newTimeById = new Map<string, string>();
      pending.forEach((p, idx) => {
        newTimeById.set(p.id, new Date(startMs + idx * gap * 60_000).toISOString());
      });

      const updated = allPosts.map((p) =>
        newTimeById.has(p.id) ? { ...p, scheduledFor: newTimeById.get(p.id)! } : p
      );
      await saveScheduledPosts(updated);

      return NextResponse.json({
        success: true,
        posts: updated,
        gapMinutes: gap,
        rescheduledCount: pending.length,
      });
    }

    if (!postId && !appId) {
      return NextResponse.json({ error: "Missing action or target id" }, { status: 400 });
    }

    const posts = await getScheduledPosts();
    const target = posts.find(
      (p) => (postId && p.id === postId) || (appId && p.appId === appId && p.status === "pending")
    );

    if (!target) {
      return NextResponse.json({ error: "Scheduled post not found" }, { status: 404 });
    }

    if (action === "reschedule") {
      if (!scheduledFor) {
        return NextResponse.json({ error: "Missing scheduledFor date/time" }, { status: 400 });
      }
      const parsed = new Date(scheduledFor);
      if (Number.isNaN(parsed.getTime())) {
        return NextResponse.json({ error: "Invalid scheduledFor date/time" }, { status: 400 });
      }
      const nextIso = parsed.toISOString();
      const updated = posts.map((p) =>
        p.id === target.id ? { ...p, scheduledFor: nextIso } : p
      );
      await saveScheduledPosts(updated);
      return NextResponse.json({ success: true, posts: updated });
    }

    if (action === "cancel") {
      const updated = posts.map((p) =>
        p.id === target.id ? { ...p, status: "cancelled" as const } : p
      );
      await saveScheduledPosts(updated);
      return NextResponse.json({ success: true, posts: updated });
    }

    if (action === "publish_now") {
      const app = await getApplicationById(target.appId);
      if (!app) {
        return NextResponse.json({ error: "Application not found" }, { status: 404 });
      }

      const broadcastRes = await broadcastToTelegram({
        app: { ...app, status: "published" },
        force: true,
      });

      if (!broadcastRes.success) {
        return NextResponse.json(
          { error: broadcastRes.error || "Telegram broadcast failed" },
          { status: 500 }
        );
      }

      const updated = posts.map((p) =>
        p.id === target.id ? { ...p, status: "published" as const } : p
      );
      await saveScheduledPosts(updated);

      // Notify community subscribers
      try {
        const settings = await getSiteSettings();
        const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
        if (token) {
          const subscriberIds = await getSubscribersForApp(app.slug);
          const version = app.latest_version || app.versions?.[0];
          const siteUrl = settings.siteUrl || "https://www.awtmods.in";
          const appUrl = `${siteUrl}/apps/${app.slug.replace(/\.html$/, "")}.html`;
          for (const subId of subscriberIds) {
            await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: subId,
                text: (
                  `⚡ <b>Update Alert: ${app.name} is Live!</b>\n\n` +
                  `🏷️ <b>Version:</b> <code>${version?.version_name || "Latest"}</code>\n` +
                  `📦 <b>Size:</b> ${version?.file_size || "APK"}\n\n` +
                  `🔗 <a href="${appUrl}">Download Latest Release</a>`
                ),
                parse_mode: "HTML",
              }),
            }).catch(() => {});
          }
        }
      } catch {}

      return NextResponse.json({ success: true, posts: updated });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { error: err.message || "Failed to update scheduled post" },
      { status: 500 }
    );
  }
}
