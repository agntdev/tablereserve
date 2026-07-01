import { Composer } from "grammy";
import type { Ctx } from "../bot.js";
import {
  inlineButton,
  inlineKeyboard,
  paginate,
} from "../toolkit/index.js";
import { getStore } from "../storage.js";
import { todayDate, addDays } from "../clock.js";
import { notifyNoShow, sendDailySummary } from "../notifications.js";

const composer = new Composer<Ctx>();

// ── Admin command ────────────────────────────────────────────────────

composer.command("admin", async (ctx) => {
  const store = getStore();
  const userId = ctx.from!.id;
  const isOwner = await store.isOwner(userId);

  if (!isOwner) {
    // First caller becomes owner
    await store.registerOwner(userId);
    await ctx.reply(
      "👋 You're now registered as the restaurant owner.\n\n" +
      "You can view bookings, manage venue settings, and handle no-shows from here.",
      { reply_markup: adminKeyboard() },
    );
    return;
  }

  await ctx.reply("👋 Welcome back! Here's your admin panel.", {
    reply_markup: adminKeyboard(),
  });
});

function adminKeyboard() {
  return inlineKeyboard([
    [inlineButton("📋 Today's bookings", "admin:today")],
    [inlineButton("📊 Capacity summary", "admin:capacity")],
    [inlineButton("📬 Send daily summary", "admin:dailysummary")],
    [inlineButton("⚙️ Venue settings", "admin:settings")],
    [inlineButton("🔍 View a booking", "admin:lookup")],
    [inlineButton("❓ Help", "menu:help")],
  ]);
}

// ── Owner guard middleware ───────────────────────────────────────────

async function requireOwner(ctx: Ctx): Promise<boolean> {
  const store = getStore();
  const userId = ctx.from!.id;
  if (!(await store.isOwner(userId))) {
    await ctx.answerCallbackQuery({ text: "Only the restaurant owner can do that.", show_alert: true });
    return false;
  }
  return true;
}

// ── Send daily summary on demand ─────────────────────────────────────

composer.callbackQuery("admin:dailysummary", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  await sendDailySummary((c: number | string, t: string, o?: any) => ctx.api.sendMessage(c, t, o));
  await ctx.editMessageText("📊 Daily summary sent!", {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// ── Today's bookings (paginated) ──────────────────────────────────────

composer.callbackQuery("admin:today", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const store = getStore();
  const config = await store.getVenueConfig();
  const today = todayDate(config.timezone);
  const bookings = await store.getDateBookingsByStatus(today, "confirmed", "completed");

  if (bookings.length === 0) {
    await ctx.editMessageText(
      "📋 No bookings for today. Enjoy a quiet day!",
      { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]) },
    );
    return;
  }

  // Show first page of bookings, paginated at 5 per page
  await showBookingsPage(ctx, bookings, 0);
});

async function showBookingsPage(ctx: Ctx, allBookings: Awaited<ReturnType<ReturnType<typeof getStore>["getDateBookingsByStatus"]>>, page: number): Promise<void> {
  const p = paginate(allBookings.map((b) => ({
    referenceCode: b.referenceCode,
    time: b.time,
    partySize: b.partySize,
    status: b.status,
    guestName: b.guestInfo.name ?? "No name",
    guestPhone: b.guestInfo.phone,
  })), { page, perPage: 5, callbackPrefix: "admin:today:page" });

  const lines = p.pageItems.map((b) =>
    `\`${b.referenceCode}\` — ${b.time} · ${b.partySize} guests · ${b.status}\n` +
    `${b.guestName}${b.guestPhone ? ` · ${b.guestPhone}` : ""}`,
  );

  const controls = p.controls.inline_keyboard.length > 0
    ? inlineKeyboard([
        ...p.controls.inline_keyboard,
        [inlineButton("⬅️ Back to admin", "admin:back")],
      ])
    : inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]);

  await ctx.editMessageText(
    `📋 Today's bookings (${allBookings.length}):\n\n${lines.join("\n\n")}`,
    { reply_markup: controls, parse_mode: "MarkdownV2" },
  );
}

// Pagination callbacks for today's bookings
composer.callbackQuery(/^admin:today:page:(prev|next):(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const targetPage = parseInt(ctx.match[2], 10);
  const store = getStore();
  const config = await store.getVenueConfig();
  const today = todayDate(config.timezone);
  const bookings = await store.getDateBookingsByStatus(today, "confirmed", "completed");

  await showBookingsPage(ctx, bookings, targetPage);
});

// ── Capacity summary (7-day forecast) ────────────────────────────────

composer.callbackQuery("admin:capacity", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const store = getStore();
  const config = await store.getVenueConfig();
  const tz = config.timezone;

  const today = todayDate(tz);

  // Get next 7 days including today
  const daysToShow = 7;
  const dayLines: string[] = [];

  for (let i = 0; i < daysToShow; i++) {
    const date = i === 0 ? today : addDays(i, tz);
    const label = i === 0 ? "Today" : formatShortDate(date, tz);
    const booked = await store.getBookedCapacity(date);
    dayLines.push(formatDayLine(label, booked, config.tableLayout));
  }

  await ctx.editMessageText(
    `📊 Capacity (next ${daysToShow} days)\n\n` +
    `Total capacity: ${config.tableLayout} covers\n` +
    `Sitting duration: ${config.sittingDuration} min\n\n` +
    `${dayLines.join("\n")}`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("⬅️ Back to admin", "admin:back")],
      ]),
    },
  );
});

function formatShortDate(dateStr: string, _tz: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${weekday} ${m}/${d}`;
}

function formatDayLine(label: string, booked: number, total: number): string {
  const pct = total > 0 ? Math.round((booked / total) * 100) : 0;
  return `• ${label}: ${booked}/${total} booked (${pct}%)`;
}

// ── Venue settings ───────────────────────────────────────────────────

composer.callbackQuery("admin:settings", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const store = getStore();
  const config = await store.getVenueConfig();

  await ctx.editMessageText(
    "⚙️ Venue settings\n\n" +
    `Open: ${config.openingHours.open} — ${config.openingHours.close}\n` +
    `Sitting duration: ${config.sittingDuration} min\n` +
    `Table layout: ${config.tableLayout} covers\n` +
    `Lead time: ${config.leadTime} min advance\n` +
    `Reminder: ${config.reminderLeadTime} min before\n` +
    `Timezone: ${config.timezone}`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("🕐 Opening hours", "admin:settings:hours")],
        [inlineButton("🪑 Table layout", "admin:settings:layout")],
        [inlineButton("⏱ Lead time", "admin:settings:leadtime")],
        [inlineButton("🔔 Reminder timing", "admin:settings:reminder")],
        [inlineButton("🌍 Timezone", "admin:settings:timezone")],
        [inlineButton("👤 Guest info fields", "admin:settings:guestfields")],
        [inlineButton("🔔 Notifications", "admin:settings:notifications")],
        [inlineButton("⬅️ Back to admin", "admin:back")],
      ]),
    },
  );
});

// ── Timezone setting ─────────────────────────────────────────────────

composer.callbackQuery("admin:settings:timezone", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:settings:timezone";
  await ctx.editMessageText(
    "Enter your timezone (e.g. America/New_York, Europe/London, Asia/Tokyo, UTC):",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "admin:settings")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:timezone") return next();
  const val = ctx.message.text.trim();

  // Basic validation — accept any IANA-like timezone name
  if (!/^[A-Za-z/_+-]+$/.test(val) || val.length < 2) {
    await ctx.reply("Please enter a valid timezone (e.g. America/New_York, UTC).");
    return;
  }

  // Verify it's a real timezone by trying to format a date with it
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: val }).format(new Date());
  } catch {
    await ctx.reply("Couldn't find that timezone. Try something like America/New_York, Europe/London, or UTC.");
    return;
  }

  const store = getStore();
  const config = await store.getVenueConfig();
  config.timezone = val;
  await store.saveVenueConfig(config);

  ctx.session.step = "idle";
  await ctx.reply(`✅ Timezone updated to ${val}.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// Opening hours
composer.callbackQuery("admin:settings:hours", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:settings:hours:open";
  await ctx.editMessageText(
    "What time does the restaurant open? (e.g. 09:00)",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "admin:settings")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:hours:open") return next();
  const val = ctx.message.text.trim();
  if (!/^\d{2}:\d{2}$/.test(val)) {
    await ctx.reply("Please use HH:MM format (e.g. 09:00).");
    return;
  }
  ctx.session.adminHoursOpen = val;
  ctx.session.step = "admin:settings:hours:close";
  await ctx.reply(`Open at ${val}. What time does it close? (e.g. 22:00)`);
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:hours:close") return next();
  const val = ctx.message.text.trim();
  if (!/^\d{2}:\d{2}$/.test(val)) {
    await ctx.reply("Please use HH:MM format (e.g. 22:00).");
    return;
  }

  const store = getStore();
  const config = await store.getVenueConfig();
  config.openingHours = { open: ctx.session.adminHoursOpen!, close: val };
  await store.saveVenueConfig(config);

  ctx.session.step = "idle";
  ctx.session.adminHoursOpen = undefined;
  await ctx.reply(`✅ Opening hours updated to ${config.openingHours.open} — ${config.openingHours.close}.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// Table layout
composer.callbackQuery("admin:settings:layout", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:settings:layout";
  await ctx.editMessageText(
    "How many covers (total seats) does the restaurant have?",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "admin:settings")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:layout") return next();
  const val = parseInt(ctx.message.text.trim(), 10);
  if (isNaN(val) || val < 1 || val > 1000) {
    await ctx.reply("Please enter a number between 1 and 1000.");
    return;
  }

  const store = getStore();
  const config = await store.getVenueConfig();
  config.tableLayout = val;
  await store.saveVenueConfig(config);

  ctx.session.step = "idle";
  await ctx.reply(`✅ Table layout updated to ${val} covers.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// Lead time
composer.callbackQuery("admin:settings:leadtime", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:settings:leadtime";
  await ctx.editMessageText(
    "How much advance notice is required? (minutes)",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "admin:settings")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:leadtime") return next();
  const val = parseInt(ctx.message.text.trim(), 10);
  if (isNaN(val) || val < 0 || val > 1440) {
    await ctx.reply("Please enter minutes (0-1440).");
    return;
  }

  const store = getStore();
  const config = await store.getVenueConfig();
  config.leadTime = val;
  await store.saveVenueConfig(config);

  ctx.session.step = "idle";
  await ctx.reply(`✅ Lead time set to ${val} minutes advance notice.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// Reminder timing
composer.callbackQuery("admin:settings:reminder", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:settings:reminder";
  await ctx.editMessageText(
    "How many minutes before the booking should the reminder be sent?",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "admin:settings")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:settings:reminder") return next();
  const val = parseInt(ctx.message.text.trim(), 10);
  if (isNaN(val) || val < 1 || val > 1440) {
    await ctx.reply("Please enter minutes (1-1440).");
    return;
  }

  const store = getStore();
  const config = await store.getVenueConfig();
  config.reminderLeadTime = val;
  await store.saveVenueConfig(config);

  ctx.session.step = "idle";
  await ctx.reply(`✅ Reminder set to ${val} minutes before booking.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// Guest info fields
composer.callbackQuery("admin:settings:guestfields", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const store = getStore();
  const owner = await store.getOwnerAccount();
  const nameStatus = owner.requiredGuestFields.name ? "✅ Required" : "Optional";
  const phoneStatus = owner.requiredGuestFields.phone ? "✅ Required" : "Optional";

  await ctx.editMessageText(
    "👤 Guest info fields\n\n" +
    `Name: ${nameStatus}\n` +
    `Phone: ${phoneStatus}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`Name: ${nameStatus}`, "admin:settings:guestfields:name")],
        [inlineButton(`Phone: ${phoneStatus}`, "admin:settings:guestfields:phone")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

composer.callbackQuery("admin:settings:guestfields:name", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;
  const store = getStore();
  const owner = await store.getOwnerAccount();
  owner.requiredGuestFields.name = !owner.requiredGuestFields.name;
  await store.saveOwnerAccount(owner);
  // Re-render the full guest-fields status screen
  const nameStatus = owner.requiredGuestFields.name ? "✅ Required" : "Optional";
  const phoneStatus = owner.requiredGuestFields.phone ? "✅ Required" : "Optional";
  await ctx.editMessageText(
    "👤 Guest info fields\n\n" +
    `Name: ${nameStatus}\n` +
    `Phone: ${phoneStatus}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`Name: ${nameStatus}`, "admin:settings:guestfields:name")],
        [inlineButton(`Phone: ${phoneStatus}`, "admin:settings:guestfields:phone")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

composer.callbackQuery("admin:settings:guestfields:phone", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;
  const store = getStore();
  const owner = await store.getOwnerAccount();
  owner.requiredGuestFields.phone = !owner.requiredGuestFields.phone;
  await store.saveOwnerAccount(owner);
  // Re-render the full guest-fields status screen
  const nameStatus = owner.requiredGuestFields.name ? "✅ Required" : "Optional";
  const phoneStatus = owner.requiredGuestFields.phone ? "✅ Required" : "Optional";
  await ctx.editMessageText(
    "👤 Guest info fields\n\n" +
    `Name: ${nameStatus}\n` +
    `Phone: ${phoneStatus}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`Name: ${nameStatus}`, "admin:settings:guestfields:name")],
        [inlineButton(`Phone: ${phoneStatus}`, "admin:settings:guestfields:phone")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

// ── Notification preferences ──────────────────────────────────────────────────

composer.callbackQuery("admin:settings:notifications", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const store = getStore();
  const owner = await store.getOwnerAccount();
  const nb = owner.notificationPrefs.newBooking ? "✅ On" : "Off";
  const ns = owner.notificationPrefs.noShow ? "✅ On" : "Off";
  const ds = owner.notificationPrefs.dailySummary ? "✅ On" : "Off";

  await ctx.editMessageText(
    "🔔 Notification preferences\n\n" +
    `New bookings: ${nb}\n` +
    `No-shows: ${ns}\n` +
    `Daily summary: ${ds}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`New bookings: ${nb}`, "admin:settings:notif:newbooking")],
        [inlineButton(`No-shows: ${ns}`, "admin:settings:notif:noshow")],
        [inlineButton(`Daily summary: ${ds}`, "admin:settings:notif:dailysummary")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

composer.callbackQuery("admin:settings:notif:newbooking", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;
  const store = getStore();
  const owner = await store.getOwnerAccount();
  owner.notificationPrefs.newBooking = !owner.notificationPrefs.newBooking;
  await store.saveOwnerAccount(owner);
  // Re-render
  const nb = owner.notificationPrefs.newBooking ? "✅ On" : "Off";
  const ns = owner.notificationPrefs.noShow ? "✅ On" : "Off";
  const ds = owner.notificationPrefs.dailySummary ? "✅ On" : "Off";
  await ctx.editMessageText(
    "🔔 Notification preferences\n\n" +
    `New bookings: ${nb}\n` +
    `No-shows: ${ns}\n` +
    `Daily summary: ${ds}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`New bookings: ${nb}`, "admin:settings:notif:newbooking")],
        [inlineButton(`No-shows: ${ns}`, "admin:settings:notif:noshow")],
        [inlineButton(`Daily summary: ${ds}`, "admin:settings:notif:dailysummary")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

composer.callbackQuery("admin:settings:notif:noshow", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;
  const store = getStore();
  const owner = await store.getOwnerAccount();
  owner.notificationPrefs.noShow = !owner.notificationPrefs.noShow;
  await store.saveOwnerAccount(owner);
  const nb = owner.notificationPrefs.newBooking ? "✅ On" : "Off";
  const ns = owner.notificationPrefs.noShow ? "✅ On" : "Off";
  const ds = owner.notificationPrefs.dailySummary ? "✅ On" : "Off";
  await ctx.editMessageText(
    "🔔 Notification preferences\n\n" +
    `New bookings: ${nb}\n` +
    `No-shows: ${ns}\n` +
    `Daily summary: ${ds}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`New bookings: ${nb}`, "admin:settings:notif:newbooking")],
        [inlineButton(`No-shows: ${ns}`, "admin:settings:notif:noshow")],
        [inlineButton(`Daily summary: ${ds}`, "admin:settings:notif:dailysummary")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

composer.callbackQuery("admin:settings:notif:dailysummary", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;
  const store = getStore();
  const owner = await store.getOwnerAccount();
  owner.notificationPrefs.dailySummary = !owner.notificationPrefs.dailySummary;
  await store.saveOwnerAccount(owner);
  const nb = owner.notificationPrefs.newBooking ? "✅ On" : "Off";
  const ns = owner.notificationPrefs.noShow ? "✅ On" : "Off";
  const ds = owner.notificationPrefs.dailySummary ? "✅ On" : "Off";
  await ctx.editMessageText(
    "🔔 Notification preferences\n\n" +
    `New bookings: ${nb}\n` +
    `No-shows: ${ns}\n` +
    `Daily summary: ${ds}\n\n` +
    "Tap to toggle:",
    {
      reply_markup: inlineKeyboard([
        [inlineButton(`New bookings: ${nb}`, "admin:settings:notif:newbooking")],
        [inlineButton(`No-shows: ${ns}`, "admin:settings:notif:noshow")],
        [inlineButton(`Daily summary: ${ds}`, "admin:settings:notif:dailysummary")],
        [inlineButton("⬅️ Back", "admin:settings")],
      ]),
    },
  );
});

// ── View a booking by ref ────────────────────────────────────────────

composer.callbackQuery("admin:lookup", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  ctx.session.step = "admin:lookup";
  await ctx.editMessageText(
    "Enter the booking reference code:",
    { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]) },
  );
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "admin:lookup") return next();
  const ref = ctx.message.text.trim().toUpperCase();
  const store = getStore();
  const booking = await store.getBooking(ref);

  if (!booking) {
    await ctx.reply(`Couldn't find a booking with reference ${ref}. Check the code and try again.`, {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
    });
    return;
  }

  ctx.session.step = "idle";
  const statusEmoji: Record<string, string> = {
    confirmed: "✅",
    cancelled: "❌",
    no_show: "🚫",
    completed: "✔️",
  };

  await ctx.reply(
    `Booking: \`${booking.referenceCode}\`\n` +
    `${statusEmoji[booking.status] ?? "❓"} Status: ${booking.status}\n` +
    `👥 ${booking.partySize} guests\n` +
    `📅 ${booking.date} at ${booking.time}\n` +
    `${booking.guestInfo.name ? `👤 Name: ${booking.guestInfo.name}\n` : ""}` +
    `${booking.guestInfo.phone ? `📞 Phone: ${booking.guestInfo.phone}\n` : ""}` +
    `Created: ${new Date(booking.createdAt).toLocaleDateString()}`,
    {
      parse_mode: "MarkdownV2",
      reply_markup: inlineKeyboard([
        ...(booking.status === "confirmed"
          ? [
            [inlineButton("🚫 Mark as no-show", `admin:no_show:${ref}`)],
            [inlineButton("✔️ Mark as completed", `admin:complete:${ref}`)],
          ]
          : []),
        [inlineButton("⬅️ Back to admin", "admin:back")],
      ]),
    },
  );
});

// ── No-show marking ──────────────────────────────────────────────────

composer.callbackQuery(/^admin:no_show:([A-Z0-9-]+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const ref = ctx.match[1];
  const store = getStore();
  const ok = await store.updateBookingStatus(ref, "no_show");

  if (!ok) {
    await ctx.editMessageText("Couldn't update that booking.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
    });
    return;
  }

  // Clear guest info for privacy
  try {
    await store.clearGuestInfo(ref);
  } catch {
    // Non-fatal
  }

  // Cancel any scheduled reminder
  try {
    const { cancelReminder } = await import("../reminder.js");
    await cancelReminder(ref);
  } catch {
    // Non-fatal
  }

  // Notify owner about the no-show
  try {
    await notifyNoShow((c: number | string, t: string, o?: any) => ctx.api.sendMessage(c, t, o), ref);
  } catch {
    // Non-fatal
  }

  await ctx.editMessageText(`🚫 Booking ${ref} marked as no-show.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

composer.callbackQuery(/^admin:complete:([A-Z0-9-]+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (!(await requireOwner(ctx))) return;

  const ref = ctx.match[1];
  const store = getStore();
  const ok = await store.updateBookingStatus(ref, "completed");

  if (!ok) {
    await ctx.editMessageText("Couldn't update that booking.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
    });
    return;
  }

  // Clear guest info for privacy
  try {
    await store.clearGuestInfo(ref);
  } catch {
    // Non-fatal
  }

  await ctx.editMessageText(`✔️ Booking ${ref} marked as completed.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to admin", "admin:back")]]),
  });
});

// ── Back to admin ────────────────────────────────────────────────────

composer.callbackQuery("admin:back", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.step = "idle";
  await ctx.editMessageText("👋 Welcome back! Here's your admin panel.", {
    reply_markup: adminKeyboard(),
  });
});

export default composer;
