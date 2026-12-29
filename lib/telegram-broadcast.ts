import { getSiteSettings, getDbClient } from "./db";
import { Application, ApplicationVersion } from "./types";
import { cleanAppSlug } from "./utils";

export interface TelegramBroadcastOptions {
  app: Application;
  version?: ApplicationVersion | null;
  customMessage?: string;
  force?: boolean;
}

export interface TelegramBroadcastResult {
  success: boolean;
  message?: string;
  messageId?: number;
  error?: string;
}

/**
 * Escapes HTML characters for Telegram HTML parse_mode
 */
function escapeHtml(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function closeHtmlTags(html: string): string {
  const tagStack: string[] = [];
  const tagRegex = /<\/?([a-zA-Z0-9]+)(?:\s+[^>]*?)?(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    const tagName = match[1].toLowerCase();
    const isSelfClosing = match[2] === "/" || ["img", "br", "hr", "input"].includes(tagName);
    const isClosing = match[0].startsWith("</");

    if (isSelfClosing) continue;
    if (isClosing) {
      if (tagStack.length > 0 && tagStack[tagStack.length - 1] === tagName) {
        tagStack.pop();
      }
    } else {
      tagStack.push(tagName);
    }
  }

  while (tagStack.length > 0) {
    html += `</${tagStack.pop()}>`;
  }
  return html;
}

function prepareSafeTelegramCaption(rawCaption: string, maxLen: number = 1024): string {
  // Strip custom tg-emoji tags to standard emojis for standard Bot API (avoids 60-char inflation per emoji)
  let cleaned = rawCaption.replace(/<tg-emoji[^>]*>(.*?)<\/tg-emoji>/gi, "$1");
  if (cleaned.length <= maxLen) {
    return cleaned;
  }

  // Find last line break or space before limit to avoid slicing tags
  let slicePoint = cleaned.lastIndexOf("\n", maxLen - 15);
  if (slicePoint < maxLen / 2) {
    slicePoint = cleaned.lastIndexOf(" ", maxLen - 15);
  }
  if (slicePoint <= 0) {
    slicePoint = maxLen - 15;
  }

  let truncated = cleaned.slice(0, slicePoint) + "...";
  return closeHtmlTags(truncated);
}

/**
 * Broadcasts an app update or release to the configured Telegram Channel
 */
export async function broadcastToTelegram(
  options: TelegramBroadcastOptions
): Promise<TelegramBroadcastResult> {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const channelId = settings.telegramChannelId || "@awtmods";
    const botUsername = settings.telegramBotUsername || "awtmods_bot";
    const siteUrl = settings.siteUrl || "https://www.awtmods.in";

    if (!token) {
      return {
        success: false,
        error: "Telegram Bot Token is not configured in Admin Settings.",
      };
    }

    if (!channelId) {
      return {
        success: false,
        error: "Telegram Channel ID is not configured in Admin Settings.",
      };
    }

    if (!options.force && settings.telegramAutoPostEnabled === false) {
      return {
        success: false,
        message: "Auto-posting is disabled in Admin Settings.",
      };
    }

    // ==========================================
    // Check Broadcasting Publishing Mode
    // Mode 1 (Default): 'bot_inline' -> Direct to channel with 3 interactive buttons
    // Mode 2: 'admin_draft' -> Pre-formatted draft sent to Admin DM first
    // Mode 3: 'userbot_mtproto' -> MTProto user session with animated emojis
    // ==========================================
    const broadcastMode = settings.telegramBroadcastMode || "bot_inline";

    // Mode 2: Admin Draft Mode (Review & 1-Tap Forward)
    if (!options.force && broadcastMode === "admin_draft") {
      const adminChatId = settings.telegramAdminChatId || "1343548529";
      const draftRes = await sendDraftPreviewToAdmin(options.app, adminChatId);
      return {
        success: draftRes.success,
        message: `Draft preview sent to Admin DM for review. Forward to ${channelId} from your Telegram Premium account to display native animated emojis!`,
      };
    }

    const { app } = options;
    const version = options.version || app.latest_version || app.versions?.[0];
    const cleanSlug = cleanAppSlug(app.slug);
    const appUrl = `${siteUrl}/apps/${cleanSlug}.html`;
    const vipDeepLink = `https://t.me/${botUsername}?start=dl_${cleanSlug.slice(0, 50)}`;

    const versionName = version?.version_name || "Latest";
    const fileSize = version?.file_size || "Varies with device";
    const categoryName = app.category?.name || "Modded App";
    const developerName = app.developer || "Aadith C V";

    const releaseNotes =
      options.customMessage ||
      version?.release_notes ||
      (app.short_description || "Premium features unlocked, ad-free experience, and performance optimizations.")
        .replace(/^\s*f(?:i|ir)st paragraph of[^\n]*/i, "")
        .trim();

    // 1. Mod Features unique to each individual app
    let modFeaturesList: string[] = [];
    if (Array.isArray(app.mod_features) && app.mod_features.length > 0) {
      modFeaturesList = app.mod_features.map((f) => String(f).trim()).filter(Boolean);
    } else if (version?.release_notes) {
      modFeaturesList = version.release_notes
        .split(/\n|•|\*|;/)
        .map((s) => s.trim().replace(/^[-•*]\s*/, ""))
        .filter((s) => s.length > 2);
    }

    if (modFeaturesList.length === 0) {
      modFeaturesList = [
        "Premium / VIP features Unlocked",
        "Audio and visual ads blocked",
        "Background playback support",
        "Smooth optimised mod version",
      ];
    }

    const formattedModFeatures = modFeaturesList
      .slice(0, 6)
      .map((feat) => `<tg-emoji emoji-id="4956649845952611245">🟢</tg-emoji> ${escapeHtml(feat)}`)
      .join("\n");

    // 2. Official Website Link (or Play Store for Android apps)
    const isPc =
      app.platform === "pc" ||
      app.category?.slug === "pc-software" ||
      Boolean(app.package_name?.toLowerCase().endsWith(".exe"));

    const storeLink =
      !isPc && app.package_name && app.package_name.includes(".") && !app.package_name.startsWith("com.awt")
        ? `https://play.google.com/store/apps/details?id=${app.package_name}`
        : appUrl;
    const storeLinkLabel = isPc ? "Official Website Link" : "Play Store / Official Site Link";

    const channelHandle = settings.telegramChannelId || "@awtmods";

    const downloadPageUrl = `${siteUrl}/apps/${cleanSlug}.html`;

    // Prepare interactive HTML caption with animated emoji support & per-app mod features
    let caption: string;
    const hasValidTemplate =
      settings.telegramPostTemplate &&
      settings.telegramPostTemplate.trim() &&
      settings.telegramPostTemplate.includes("{app_name}");

    const cleanAppTag = app.name.replace(/[^a-zA-Z0-9]/g, "");
    const tags = `#${cleanAppTag} #AWTMods #ModAPK`;

    if (hasValidTemplate) {
      caption = settings.telegramPostTemplate!
        .replace(/{app_name}/g, escapeHtml(app.name))
        .replace(/{version}/g, escapeHtml(versionName))
        .replace(/{file_size}/g, escapeHtml(fileSize))
        .replace(/{category}/g, escapeHtml(categoryName))
        .replace(/{developer}/g, escapeHtml(developerName))
        .replace(/{store_link}/g, storeLink)
        .replace(/{mod_features}/g, formattedModFeatures)
        .replace(/{channel_handle}/g, channelHandle)
        .replace(/{release_notes}/g, escapeHtml(releaseNotes.slice(0, 400)))
        .replace(/{app_url}/g, appUrl)
        .replace(/{download_url}/g, downloadPageUrl)
        .replace(/{clean_slug}/g, escapeHtml(cleanSlug))
        .replace(/{vip_link}/g, vipDeepLink);

      if (!caption.includes("#AWTMods")) {
        caption += `\n\n${tags}`;
      }
    } else {
      caption = [
        `<tg-emoji emoji-id="4956420911310832630">👑</tg-emoji> <b>${escapeHtml(app.name)}</b> <tg-emoji emoji-id="4956739572114392015">💎</tg-emoji> <b>[VIP]</b>`,
        `<tg-emoji emoji-id="4958529074533238201">ℹ️</tg-emoji> <b>Version:</b> <code>${escapeHtml(versionName)}</code> <tg-emoji emoji-id="4956290155326473271">🔔</tg-emoji> <b>#update</b>`,
        `<tg-emoji emoji-id="4958689671950369798">🔗</tg-emoji> <a href="${storeLink}">${storeLinkLabel}</a>`,
        ``,
        `<u><b>Features &amp; Mod Info:</b></u> <tg-emoji emoji-id="4956606007221421405">❤️‍🔥</tg-emoji>`,
        formattedModFeatures,
        ``,
        `<tg-emoji emoji-id="4958534696645428119">‼️</tg-emoji> <i>Clean &amp; 100% Virus-Free ${isPc ? "Software" : "APK"} (Verified &amp; Safe to Install)</i>`,
        ``,
        `<tg-emoji emoji-id="4958714479681471536">⭐️</tg-emoji> <b>Join Channel ➔</b> ${channelHandle}`,
        ``,
        tags,
      ].join("\n");
    }

    // 1. DevUploads & external mirrors detection for channel post buttons
    const devUploadsMirror = version?.download_sources?.find(
      (s) =>
        s.download_url &&
        (s.download_url.includes("devuploads.com") ||
          s.hosting_provider === "custom" ||
          s.mirror_name?.toLowerCase().includes("devuploads"))
    ) || version?.download_sources?.find(
      (s) => s.download_url && !s.download_url.includes("t.me")
    );

    const inlineKeyboard: any[][] = [
      [
        {
          text: "⚡ DOWNLOAD NOW (Instant VIP)",
          url: vipDeepLink,
        },
      ],
      [
        {
          text: "🌐 DOWNLOAD NOW (Website)",
          url: downloadPageUrl,
        },
      ],
    ];

    const replyMarkup = { inline_keyboard: inlineKeyboard };

    // Resolve app photo banner: prefer app.icon_url or app.banner_url
    let photoUrl = app.icon_url || app.banner_url;
    if (photoUrl && photoUrl.startsWith("/")) {
      photoUrl = `${siteUrl}${photoUrl}`;
    }

    // Auto-fetch real icon from Google Play if missing or placeholder
    if (!photoUrl || photoUrl.includes("icon.png") || photoUrl.includes("default-app.png")) {
      if (app.package_name && app.package_name.includes(".") && !app.package_name.startsWith("com.awt")) {
        try {
          const mod = await import("google-play-scraper");
          const gplay = (mod as any).default || mod;
          const playData = await gplay.app({ appId: app.package_name });
          if (playData?.icon) {
            photoUrl = playData.icon;
            // Asynchronously persist to database so future visits have it
            const supabase = getDbClient();
            if (supabase && app.id) {
              supabase.from("applications").update({ icon_url: photoUrl, banner_url: playData.headerImage || null }).eq("id", app.id).then(() => {});
            }
          }
        } catch (gpErr) {
          console.warn("Could not scrape Google Play icon for broadcast:", gpErr);
        }
      }
    }

    if (!photoUrl || photoUrl.includes("icon.png") || photoUrl.includes("default-app.png")) {
      photoUrl = "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=500&auto=format&fit=crop&q=60";
    }

    const isHttpUrl = Boolean(photoUrl && (photoUrl.startsWith("http://") || photoUrl.startsWith("https://")));

    // Helper to send photo or message with auto-fallback for custom emojis
    const sendWithFallback = async (usePhoto: boolean) => {
      let currentCaption = caption;
      let endpoint = usePhoto ? "sendPhoto" : "sendMessage";
      let payload: any = {
        chat_id: channelId,
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      };

      if (usePhoto) {
        payload.photo = photoUrl;
        payload.caption = prepareSafeTelegramCaption(currentCaption, 1024);
      } else {
        payload.text = currentCaption.length > 4096 ? prepareSafeTelegramCaption(currentCaption, 4096) : currentCaption;
        payload.disable_web_page_preview = false;
      }

      let res = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      let data = await res.json();

      // If Telegram rejects due to entities, custom emoji or unclosed tags, retry with sanitized plain text
      if (!data.ok && (
        data.description?.toLowerCase().includes("entity") ||
        data.description?.toLowerCase().includes("parse") ||
        data.description?.toLowerCase().includes("custom_emoji")
      )) {
        const plainCaption = prepareSafeTelegramCaption(currentCaption, usePhoto ? 1024 : 4096);
        if (usePhoto) {
          payload.caption = plainCaption;
        } else {
          payload.text = plainCaption;
        }

        res = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        data = await res.json();

        // If it still fails, strip all HTML tags completely
        if (!data.ok && data.description?.toLowerCase().includes("parse")) {
          const stripped = currentCaption.replace(/<[^>]*>/g, "");
          if (usePhoto) {
            payload.caption = stripped.length > 1024 ? stripped.slice(0, 1020) + "..." : stripped;
          } else {
            payload.text = stripped.length > 4096 ? stripped.slice(0, 4090) + "..." : stripped;
          }
          delete payload.parse_mode;

          res = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          data = await res.json();
        }
      }

      return data;
    };

    // Mode 3: Telegram Premium Userbot (MTProto)
    if (
      broadcastMode === "userbot_mtproto" &&
      settings.telegramUserApiId &&
      settings.telegramUserApiHash &&
      settings.telegramUserSessionString
    ) {
      const ubRes = await broadcastViaUserbot(
        settings,
        channelId,
        caption,
        isHttpUrl ? photoUrl : undefined,
        {
          vipUrl: vipDeepLink,
          devUploadsUrl: devUploadsMirror?.download_url,
          websiteUrl: downloadPageUrl,
        }
      );
      if (ubRes.success) {
        return ubRes;
      }
      console.warn("Userbot broadcast failed, falling back to Bot API Mode 1:", ubRes.error);
    }

    if (isHttpUrl) {
      try {
        const photoData = await sendWithFallback(true);
        if (photoData.ok) {
          notifySubscribersOfAppUpdate(app, {
            version_name: versionName,
            version_code: version?.version_code,
            release_notes: version?.release_notes || undefined,
          }, downloadPageUrl).catch(() => {});

          import("./telegram-scheduler")
            .then((m) => m.markAppScheduledPostsPublished(app.id))
            .catch(() => {});

          return {
            success: true,
            message: `Successfully posted ${app.name} to ${channelId}`,
            messageId: photoData.result?.message_id,
          };
        }
        console.warn("sendPhoto failed, falling back to sendMessage:", photoData.description);
      } catch (err) {
        console.warn("sendPhoto exception, falling back to sendMessage:", err);
      }
    }

    // Fallback: sendMessage
    const msgData = await sendWithFallback(false);
    if (!msgData.ok) {
      return {
        success: false,
        error: msgData.description || "Telegram API rejected the broadcast request.",
      };
    }

    notifySubscribersOfAppUpdate(app, {
      version_name: versionName,
      version_code: version?.version_code,
      release_notes: version?.release_notes || undefined,
    }, downloadPageUrl).catch(() => {});

    import("./telegram-scheduler")
      .then((m) => m.markAppScheduledPostsPublished(app.id))
      .catch(() => {});

    return {
      success: true,
      message: `Successfully posted ${app.name} to ${channelId}`,
      messageId: msgData.result?.message_id,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || "Failed to broadcast to Telegram",
    };
  }
}

/**
 * Sends a test ping to verify Telegram Bot configuration
 */
export async function testTelegramConnection(
  targetChat?: string
): Promise<TelegramBroadcastResult> {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const chatId = targetChat || settings.telegramChannelId || "@awtmods";

    if (!token) {
      return {
        success: false,
        error: "Telegram Bot Token is not configured. Please save your token first.",
      };
    }

    const testText = [
      `<tg-emoji emoji-id="5443026723220265219">🤖</tg-emoji> <b>AWTMods Telegram Bot Connected!</b>`,
      ``,
      `<tg-emoji emoji-id="5445284980978644754">✅</tg-emoji> This is an interactive test confirmation from <b>AWTMods Admin Console</b>.`,
      `<tg-emoji emoji-id="5447644880824188382">⚡</tg-emoji> Auto-poster, custom emojis, and VIP bot channels are active!`,
      `<tg-emoji emoji-id="5445077613506757650">⏰</tg-emoji> <b>Timestamp:</b> ${new Date().toISOString()}`,
    ].join("\n");

    let res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: testText,
        parse_mode: "HTML",
      }),
    });

    let data = await res.json();

    // Fallback if custom emoji tags rejected
    if (!data.ok && (data.description?.includes("ENTITY") || data.description?.includes("custom_emoji"))) {
      const plainText = testText.replace(/<tg-emoji[^>]*>(.*?)<\/tg-emoji>/gi, "$1");
      res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: plainText,
          parse_mode: "HTML",
        }),
      });
      data = await res.json();
    }
    if (!data.ok) {
      return {
        success: false,
        error: data.description || "Failed to send test message to Telegram.",
      };
    }

    return {
      success: true,
      message: `Test message successfully delivered to ${chatId}!`,
      messageId: data.result?.message_id,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err.message || "Failed to reach Telegram API",
    };
  }
}

/**
 * Sends an interactive Draft Broadcast Preview to the Admin with 1-tap Approve & Edit buttons
 */
export async function sendDraftPreviewToAdmin(
  app: Application,
  adminChatId: number | string
): Promise<TelegramBroadcastResult> {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      return { success: false, error: "Bot token missing" };
    }

    const version = app.latest_version || app.versions?.[0];
    const cleanSlug = cleanAppSlug(app.slug);
    const siteUrl = settings.siteUrl || "https://www.awtmods.in";
    const appUrl = `${siteUrl}/apps/${cleanSlug}.html`;
    const channelId = settings.telegramChannelId || "@awtmods";
    const botUsername = settings.telegramBotUsername || "awtmods_bot";
    const vipDeepLink = `https://t.me/${botUsername}?start=dl_${cleanSlug.slice(0, 50)}`;
    const downloadPageUrl = `${siteUrl}/apps/${cleanSlug}.html`;

    const versionName = version?.version_name || "Latest";
    const versionCode = version?.version_code || 1;
    const fileSize = version?.file_size || "Varies with device";

    let modFeaturesList: string[] = [];
    if (Array.isArray(app.mod_features) && app.mod_features.length > 0) {
      modFeaturesList = app.mod_features.map((f) => String(f).trim()).filter(Boolean);
    } else if (version?.release_notes) {
      modFeaturesList = version.release_notes
        .split(/\n|•|\*|;/)
        .map((s) => s.trim().replace(/^[-•*]\s*/, ""))
        .filter((s) => s.length > 2);
    }
    if (modFeaturesList.length === 0) {
      modFeaturesList = [
        "Premium / VIP features Unlocked",
        "Audio and visual ads blocked",
        "Smooth optimised mod version",
        "Clean & verified APK (Safe to Install)",
      ];
    }

    const formattedModFeatures = modFeaturesList
      .slice(0, 6)
      .map((feat) => `<tg-emoji emoji-id="4956649845952611245">🟢</tg-emoji> ${escapeHtml(feat)}`)
      .join("\n");

    const isPc =
      app.platform === "pc" ||
      app.category?.slug === "pc-software" ||
      Boolean(app.package_name?.toLowerCase().endsWith(".exe"));

    const storeLink =
      !isPc && app.package_name && app.package_name.includes(".") && !app.package_name.startsWith("com.awt")
        ? `https://play.google.com/store/apps/details?id=${app.package_name}`
        : appUrl;
    const storeLinkLabel = isPc ? "Official Website Link" : "Play Store / Official Site Link";

    const devUploadsMirror = version?.download_sources?.find(
      (s) =>
        s.download_url &&
        (s.download_url.includes("devuploads.com") ||
          s.hosting_provider === "custom" ||
          s.mirror_name?.toLowerCase().includes("devuploads"))
    ) || version?.download_sources?.find(
      (s) => s.download_url && !s.download_url.includes("t.me")
    );

    const postDraft = [
      `<tg-emoji emoji-id="4956420911310832630">👑</tg-emoji> <b>${escapeHtml(app.name)}</b> <tg-emoji emoji-id="4956739572114392015">💎</tg-emoji> <b>[VIP]</b>`,
      `<tg-emoji emoji-id="4958529074533238201">ℹ️</tg-emoji> <b>Version:</b> <code>${escapeHtml(versionName)}</code> <tg-emoji emoji-id="4956290155326473271">🔔</tg-emoji> <b>#update</b>`,
      `<tg-emoji emoji-id="4958689671950369798">🔗</tg-emoji> <a href="${storeLink}">${storeLinkLabel}</a>`,
      ``,
      `<u><b>Features &amp; Mod Info:</b></u> <tg-emoji emoji-id="4956606007221421405">❤️‍🔥</tg-emoji>`,
      formattedModFeatures,
      ``,
      `<tg-emoji emoji-id="4958534696645428119">‼️</tg-emoji> <i>Clean &amp; 100% Virus-Free ${isPc ? "Software" : "APK"} (Verified &amp; Safe to Install)</i>`,
      ``,
      `<tg-emoji emoji-id="4958714479681471536">⭐️</tg-emoji> <b>Join Channel ➔</b> ${channelId}`,
    ].join("\n");

    const previewMessageText = [
      `📋 <b>CHANNEL BROADCAST DRAFT PREVIEW</b>`,
      `<i>Review how this post will look before sending to <b>${channelId}</b>:</i>`,
      `━━━━━━━━━━━━━━━━━━━━`,
      postDraft,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🔘 <b>Post Buttons to be Attached:</b>`,
      `1. ⚡ DOWNLOAD NOW (Instant VIP)`,
      `2. 🌐 DOWNLOAD NOW (Website)`,
      ``,
      `🏷️ <b>Version Code:</b> <code>${versionCode}</code> | 📦 <b>Size:</b> ${fileSize}`,
      `📌 <b>Website Status:</b> <code>${app.status === "draft" ? "📁 DRAFT (Unpublished)" : "🌐 PUBLISHED (Live)"}</code>`,
    ].join("\n");

    const isDraft = app.status === "draft";
    const websiteActionButton = isDraft
      ? { text: "🌐 Publish on Website", callback_data: `wiz_pubsite:${app.id}` }
      : { text: "📁 Save as Draft", callback_data: `wiz_draft:${app.id}` };

    const adminButtons = [
      [
        {
          text: "🚀 Approve & Broadcast Now",
          callback_data: `wiz_approve:${app.id}`,
        },
        {
          text: "⏰ Schedule Post",
          callback_data: `wiz_sched:${app.id}`,
        },
      ],
      [
        websiteActionButton,
        {
          text: isDraft ? "👀 Preview on Website" : "🌐 View Live App",
          url: appUrl,
        },
      ],
      [
        {
          text: "🔢 Edit Version Code",
          callback_data: `wiz_code:${app.id}`,
        },
        {
          text: "📦 Edit App Size",
          callback_data: `wiz_size:${app.id}`,
        },
      ],
      [
        {
          text: "🖼️ Change Logo Photo",
          callback_data: `wiz_logo:${app.id}`,
        },
        {
          text: "📝 Edit Mod Features",
          callback_data: `wiz_feat:${app.id}`,
        },
      ],
      [
        {
          text: "🗑️ Delete Post",
          callback_data: `wiz_delete:${app.id}`,
        },
      ],
    ];

    let photoUrl = app.icon_url;
    if (photoUrl && photoUrl.startsWith("/")) {
      photoUrl = `${siteUrl}${photoUrl}`;
    }

    let sent = false;
    if (
      photoUrl &&
      (photoUrl.startsWith("http://") || photoUrl.startsWith("https://")) &&
      !photoUrl.includes("default-app.png")
    ) {
      try {
        const photoRes = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: adminChatId,
            photo: photoUrl,
            caption: previewMessageText.slice(0, 1024),
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: adminButtons },
          }),
        });
        const photoData = await photoRes.json();
        sent = photoData.ok;
      } catch (err) {
        console.warn("Draft preview photo failed:", err);
      }
    }

    if (!sent) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          text: previewMessageText,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: adminButtons },
        }),
      });
    }

    return { success: true };
  } catch (err: any) {
    console.error("sendDraftPreviewToAdmin error:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Broadcasts directly using an authenticated Telegram User session (MTProto via GramJS)
 * This allows a Telegram Premium user account to publish posts with 100% native animated emojis.
 */
export async function broadcastViaUserbot(
  settings: any,
  channelId: string,
  caption: string,
  photoUrl?: string,
  downloadLinks?: { vipUrl: string; devUploadsUrl?: string; websiteUrl: string }
): Promise<TelegramBroadcastResult> {
  const apiId = parseInt(settings.telegramUserApiId || "", 10);
  const apiHash = settings.telegramUserApiHash || "";
  const sessionString = settings.telegramUserSessionString || "";

  if (!apiId || !apiHash || !sessionString) {
    return {
      success: false,
      error: "Telegram Userbot API ID, API Hash, or Session String not configured in Admin Settings.",
    };
  }

  try {
    const { TelegramClient } = await import("telegram");
    const { StringSession } = await import("telegram/sessions/index.js");

    const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
      connectionRetries: 3,
      useWSS: false,
    });

    await client.connect();

    // In Userbot mode, append download links as clean text hyperlinks since normal user messages cannot hold inline buttons
    let fullMessage = caption;
    if (downloadLinks) {
      fullMessage += "\n\n<b>DOWNLOAD NOW:</b>\n";
      fullMessage += `⚡ <a href="${downloadLinks.vipUrl}">Instant VIP Direct Download</a>\n`;
      fullMessage += `🌐 <a href="${downloadLinks.websiteUrl}">Website Download</a>`;
    }

    let targetPeer: any = channelId;
    if (targetPeer.startsWith("@")) {
      targetPeer = targetPeer.slice(1);
    }

    let res: any;
    if (photoUrl && (photoUrl.startsWith("http://") || photoUrl.startsWith("https://"))) {
      res = await client.sendMessage(targetPeer, {
        message: fullMessage,
        file: photoUrl,
        parseMode: "html",
      });
    } else {
      res = await client.sendMessage(targetPeer, {
        message: fullMessage,
        parseMode: "html",
      });
    }

    await client.disconnect();

    return {
      success: true,
      message: `Successfully posted via Telegram Premium Userbot with animated emojis to ${channelId}`,
      messageId: res?.id,
    };
  } catch (err: any) {
    console.error("broadcastViaUserbot error:", err);
    return {
      success: false,
      error: err.message || "Failed to broadcast via Telegram Userbot",
    };
  }
}

/**
 * Sends a notification directly to users who subscribed to this app via /notify
 */
export async function notifySubscribersOfAppUpdate(
  app: { name: string; slug: string; icon_url?: string | null },
  version: { version_name?: string | null; version_code?: number | null; release_notes?: string | null },
  downloadUrl?: string
): Promise<{ notifiedCount: number }> {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const botUser = settings.telegramBotUsername || "awtmods_bot";
    const siteUrl = settings.siteUrl || "https://www.awtmods.in";
    if (!token) return { notifiedCount: 0 };

    const { getSubscribersForApp } = await import("./telegram-vip");
    const subIds = await getSubscribersForApp(app.slug);
    if (!subIds || subIds.length === 0) return { notifiedCount: 0 };

    const cleanSlug = cleanAppSlug(app.slug);
    const appUrl = `${siteUrl}/apps/${cleanSlug}.html`;
    const vipDeepLink = `https://t.me/${botUser}?start=dl_${cleanSlug.slice(0, 50)}`;
    const displayVersion = version.version_name || (version.version_code ? `v${version.version_code}` : "Latest");

    const text = [
      `🔔 <b>NEW MOD UPDATE AVAILABLE: ${escapeHtml(app.name)}!</b>`,
      ``,
      `🏷️ <b>Version:</b> <code>${escapeHtml(displayVersion)}</code>`,
      version.release_notes ? `📝 <b>Changelog:</b>\n<i>${escapeHtml(version.release_notes.slice(0, 200))}</i>\n` : ``,
      `⚡ Direct VIP and website downloads are available now!`,
    ].filter(Boolean).join("\n");

    const reply_markup = {
      inline_keyboard: [
        [
          { text: "⚡ Direct VIP Download", url: vipDeepLink },
          { text: "🌐 View on Website", url: appUrl },
        ],
      ],
    };

    let sent = 0;
    for (const subId of subIds) {
      try {
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: subId,
            text,
            parse_mode: "HTML",
            reply_markup,
          }),
        });
        sent++;
      } catch {}
    }

    return { notifiedCount: sent };
  } catch (err) {
    console.warn("notifySubscribersOfAppUpdate error:", err);
    return { notifiedCount: 0 };
  }
}

export interface PatcherStagedAlertOptions {
  app: {
    id?: string | null;
    name: string;
    package_name?: string | null;
    icon_url?: string | null;
    banner_url?: string | null;
    slug?: string;
  };
  versionId: string;
  versionCode: number;
  versionName?: string;
  fileSize?: string;
  releaseNotes?: string;
  downloadUrl?: string;
  radarMatchText?: string;
}

/**
 * Sends an instant staged release alert to Admin DM on Telegram with the app logo and 1-tap Publish button
 */
export async function sendPatcherStagedAlertToAdmin(
  options: PatcherStagedAlertOptions
): Promise<TelegramBroadcastResult> {
  try {
    const settings = await getSiteSettings();
    const token = settings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN;
    const adminChatId = settings.telegramAdminChatId || "1343548529";
    const siteUrl = settings.siteUrl || "https://www.awtmods.in";

    if (!token || !adminChatId) {
      return { success: false, error: "Telegram bot token or adminChatId not configured" };
    }

    const { app, versionId, versionCode, versionName, fileSize, releaseNotes, downloadUrl, radarMatchText } = options;

    const displayVersion = versionName || `v${versionCode}`;
    const cleanNotes = (releaseNotes || "Base Update\nNew Features\nBug Fixes").trim();

    // Prepare photo URL
    let photoUrl = app.icon_url || app.banner_url;
    if (photoUrl && photoUrl.startsWith("/")) {
      photoUrl = `${siteUrl}${photoUrl}`;
    }

    if (!photoUrl || photoUrl.includes("icon.png") || photoUrl.includes("default-app.png")) {
      if (app.package_name && app.package_name.includes(".") && !app.package_name.startsWith("com.awt")) {
        try {
          const mod = await import("google-play-scraper");
          const gplay = (mod as any).default || mod;
          const playData = await gplay.app({ appId: app.package_name });
          if (playData?.icon) photoUrl = playData.icon;
        } catch {}
      }
    }
    if (!photoUrl || photoUrl.includes("icon.png") || photoUrl.includes("default-app.png")) {
      photoUrl = "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=500&auto=format&fit=crop&q=60";
    }

    const caption = [
      `🚀 <b>NEW APK STAGED FROM PATCHER</b>`,
      ``,
      `📱 <b>App:</b> <b>${escapeHtml(app.name)}</b>`,
      `📦 <b>Package:</b> <code>${escapeHtml(app.package_name || "unknown")}</code>`,
      `🔢 <b>Version Code:</b> <code>v${versionCode}</code> (<i>${escapeHtml(displayVersion)}</i>)`,
      fileSize ? `💾 <b>File Size:</b> <code>${escapeHtml(fileSize)}</code>` : ``,
      radarMatchText ? `${radarMatchText}` : ``,
      ``,
      `📝 <b>Changelog:</b>`,
      `<code>${escapeHtml(cleanNotes.slice(0, 300))}</code>`,
      ``,
      `🔗 <b>Download Link:</b>`,
      `<code>${escapeHtml(downloadUrl || "https://t.me/awtmods")}</code>`,
      ``,
      `💡 <i>Tap <b>Publish Live</b> below to approve immediately, or reply to this message with a new download link (e.g. from Telegram channel or DevUploads).</i>`,
    ].filter(Boolean).join("\n");

    const replyMarkup = {
      inline_keyboard: [
        [
          {
            text: "🚀 1-Tap Publish Live",
            callback_data: `stage_pub_${versionId}`,
          },
          {
            text: "🗑️ Discard Draft",
            callback_data: `stage_del_${versionId}`,
          },
        ],
        [
          {
            text: "🌐 Open Admin Patcher Dashboard",
            url: `${siteUrl}/admin/patcher`,
          },
        ],
      ],
    };

    const isHttpUrl = photoUrl && (photoUrl.startsWith("http://") || photoUrl.startsWith("https://"));

    if (isHttpUrl) {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: adminChatId,
          photo: photoUrl,
          caption: caption.length > 1024 ? caption.slice(0, 1020) + "..." : caption,
          parse_mode: "HTML",
          reply_markup: replyMarkup,
        }),
      });
      const data = await res.json();
      if (data.ok) {
        return { success: true, messageId: data.result?.message_id };
      }
      console.warn("sendPatcherStagedAlertToAdmin sendPhoto failed, fallback to sendMessage:", data.description);
    }

    // Fallback: sendMessage
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: adminChatId,
        text: caption,
        parse_mode: "HTML",
        disable_web_page_preview: false,
        reply_markup: replyMarkup,
      }),
    });
    const data = await res.json();
    return {
      success: !!data.ok,
      messageId: data.result?.message_id,
      error: data.description,
    };
  } catch (err: any) {
    console.error("sendPatcherStagedAlertToAdmin error:", err);
    return { success: false, error: err.message };
  }
}
