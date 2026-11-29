import { NextResponse } from "next/server";
import { processDueScheduledPosts } from "@/lib/telegram-scheduler";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

export async function GET() {
  try {
    const scheduledPosts = await processDueScheduledPosts();
    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      scheduledPosts,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "Failed to process scheduled posts" },
      { status: 500 }
    );
  }
}
