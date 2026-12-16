import crypto from "crypto";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSiteSettings } from "@/lib/db";
import { getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

function getSupabaseServiceClient() {
  const url =
    getEnv("NEXT_PUBLIC_SUPABASE_URL") ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    "https://uzmskxruuvfgokststox.supabase.co";
  const key =
    getEnv("SUPABASE_SERVICE_ROLE_KEY") ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "";

  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function normalizeAdminEmail(rawIdentifier: string): string {
  const clean = rawIdentifier.trim().toLowerCase();
  if (!clean) return "";
  if (!clean.includes("@")) {
    if (clean === "admin" || clean === "superadmin") return "admin@awtmods.in";
    return `${clean}@awtmods.in`;
  }
  return clean;
}

function hashOtp(otp: string, email: string): string {
  return crypto.createHash("sha256").update(`${email}:${otp}`).digest("hex");
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const action = body.action as "request" | "verify";
    const cleanEmail = normalizeAdminEmail(body.identifier || body.email || "");

    if (!cleanEmail) {
      return NextResponse.json({ error: "Username or email is required" }, { status: 400 });
    }

    const supabase = getSupabaseServiceClient();
    if (!supabase) {
      return NextResponse.json({ error: "Admin service unavailable" }, { status: 500 });
    }

    const resetKey = `admin_pw_reset_${cleanEmail}`;

    if (action === "request") {
      const { data: adminRow, error: adminErr } = await supabase
        .from("admins")
        .select("id, auth_user_id, email, is_active")
        .eq("email", cleanEmail)
        .maybeSingle();

      if (adminErr || !adminRow || !adminRow.is_active) {
        return NextResponse.json(
          { error: "No active administrator account found for that email." },
          { status: 404 }
        );
      }

      const settings = await getSiteSettings().catch(() => null);
      const token = settings?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || "";
      const adminChatId = settings?.telegramAdminChatId || 1343548529;

      if (!token) {
        return NextResponse.json(
          { error: "Telegram Bot token is not configured for recovery." },
          { status: 503 }
        );
      }

      const otp = String(crypto.randomInt(100000, 999999));
      const payload = {
        email: cleanEmail,
        authUserId: adminRow.auth_user_id,
        otpHash: hashOtp(otp, cleanEmail),
        expiresAt: Date.now() + 10 * 60 * 1000,
        attempts: 0,
      };

      const { error: saveErr } = await supabase.from("site_settings").upsert(
        {
          setting_key: resetKey,
          setting_value: payload,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "setting_key" }
      );

      if (saveErr) {
        return NextResponse.json({ error: "Failed to create recovery token" }, { status: 500 });
      }

      const tgRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          text:
            `🔐 <b>AWTMods Admin Password Recovery</b>\n\n` +
            `📧 <b>Account:</b> <code>${cleanEmail}</code>\n` +
            `🔑 <b>Recovery Code:</b> <code>${otp}</code>\n\n` +
            `<i>Valid for 10 minutes. Ignore if you did not request this.</i>`,
          parse_mode: "HTML",
        }),
      });

      if (!tgRes.ok) {
        return NextResponse.json(
          { error: "Failed to deliver recovery code to Admin Telegram." },
          { status: 502 }
        );
      }

      return NextResponse.json({
        success: true,
        message: "Recovery code sent to your Admin Telegram Bot.",
      });
    }

    if (action === "verify") {
      const otp = String(body.otp || "").trim();
      const newPassword = String(body.newPassword || "").trim();

      if (!/^\d{6}$/.test(otp)) {
        return NextResponse.json({ error: "Enter the 6-digit recovery code." }, { status: 400 });
      }
      if (newPassword.length < 8) {
        return NextResponse.json(
          { error: "New password must be at least 8 characters." },
          { status: 400 }
        );
      }

      const { data: row } = await supabase
        .from("site_settings")
        .select("setting_value")
        .eq("setting_key", resetKey)
        .maybeSingle();

      const record = row?.setting_value;
      if (!record || !record.otpHash || !record.authUserId) {
        return NextResponse.json(
          { error: "No active recovery request found. Request a new code." },
          { status: 400 }
        );
      }

      if (Date.now() > Number(record.expiresAt || 0)) {
        await supabase.from("site_settings").delete().eq("setting_key", resetKey);
        return NextResponse.json(
          { error: "Recovery code expired. Please request a new code." },
          { status: 400 }
        );
      }

      const attempts = Number(record.attempts || 0);
      if (attempts >= 5) {
        await supabase.from("site_settings").delete().eq("setting_key", resetKey);
        return NextResponse.json(
          { error: "Too many invalid attempts. Request a new code." },
          { status: 429 }
        );
      }

      const candidateHash = hashOtp(otp, cleanEmail);
      const expectedBuf = Buffer.from(record.otpHash, "hex");
      const candidateBuf = Buffer.from(candidateHash, "hex");
      const valid =
        expectedBuf.length === candidateBuf.length &&
        crypto.timingSafeEqual(expectedBuf, candidateBuf);

      if (!valid) {
        await supabase
          .from("site_settings")
          .update({
            setting_value: { ...record, attempts: attempts + 1 },
            updated_at: new Date().toISOString(),
          })
          .eq("setting_key", resetKey);
        return NextResponse.json({ error: "Invalid recovery code." }, { status: 400 });
      }

      const { error: updateErr } = await supabase.auth.admin.updateUserById(record.authUserId, {
        password: newPassword,
      });

      if (updateErr) {
        return NextResponse.json(
          { error: updateErr.message || "Failed to update password." },
          { status: 500 }
        );
      }

      await supabase.from("site_settings").delete().eq("setting_key", resetKey);

      try {
        const settings = await getSiteSettings().catch(() => null);
        const token = settings?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || "";
        const adminChatId = settings?.telegramAdminChatId || 1343548529;
        if (token) {
          await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: adminChatId,
              text: `✅ <b>Admin Password Updated</b>\n\nPassword for <code>${cleanEmail}</code> was reset via Telegram recovery.`,
              parse_mode: "HTML",
            }),
          }).catch(() => {});
        }
      } catch {}

      return NextResponse.json({
        success: true,
        message: "Password updated! You can now sign in.",
      });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Password recovery failed" },
      { status: 500 }
    );
  }
}
