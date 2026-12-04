import { NextResponse } from "next/server";
import { processDueScheduledPosts } from "@/lib/telegram-scheduler";
import { processDueVipAutoDeletes } from "@/lib/telegram-vip";
import { getSiteSettings } from "@/lib/db";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

export async function GET() {
  try {
    const settings = await getSiteSettings().catch(() => null);
    const token = settings?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || "";
    const [scheduledPosts, vipDeletedCount] = await Promise.all([
      processDueScheduledPosts(),
      processDueVipAutoDeletes(token).catch(() => 0),
    ]);
    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      scheduledPosts,
      vipDeletedCount,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed to process scheduled posts" },
      { status: 500 }
    );
  }
}
