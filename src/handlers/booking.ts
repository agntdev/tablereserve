import { Composer } from "grammy";
import type { Ctx } from "../bot.js";
import {
  registerMainMenuItem,
  inlineButton,
  inlineKeyboard,
} from "../toolkit/index.js";
import { getStore } from "../storage.js";
import { now, todayDate, addDays } from "../clock.js";
import { scheduleReminderRaw, cancelReminder } from "../reminder.js";
import { notifyNewBooking, notifyCancel } from "../notifications.js";

export interface BookingSession {
  step?: "idle" | "booking:party_size" | "booking:date" | "booking:time" | "booking:guest_info" | "booking:confirm" | "cancelling" | "reschedule:ref" | "reschedule:date" | "reschedule:time" | "reschedule:confirm";
  bookingFlow?: {
    partySize?: number;
    date?: string;
    time?: string;
    guestName?: string;
    guestPhone?: string;
    rescheduleRef?: string;
  };
}

// Register the main menu button
registerMainMenuItem({ label: "📅 Book a table", data: "booking:start", order: 10 });

const composer = new Composer<Ctx>();

// ── Start booking flow ──────────────────────────────────────────────

composer.callbackQuery("booking:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const config = await store.getVenueConfig();
  const tz = config.timezone;
  const d = now();
  const leadMs = config.leadTime * 60000;
  const cutoffMs = d.getTime() + leadMs;

  ctx.session.step = "booking:party_size";
  ctx.session.bookingFlow = {};

  // Party size selection: 1-8 as quick buttons, plus option to type
  const rows = [
    [1, 2, 3, 4].map((n) => inlineButton(`${n}`, `booking:party:${n}`)),
    [5, 6, 7, 8].map((n) => inlineButton(`${n}`, `booking:party:${n}`)),
    [inlineButton("Larger party", "booking:party:custom")],
    [inlineButton("⬅️ Back to menu", "menu:main")],
  ];

  await ctx.editMessageText("How many guests?", {
    reply_markup: inlineKeyboard(rows),
  });
});

// ── Party size handling ──────────────────────────────────────────────

composer.callbackQuery(/^booking:party:(\d+|custom)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const val = ctx.match[1];
  if (val === "custom") {
    ctx.session.step = "booking:party_size";
    await ctx.editMessageText(
      "How many guests? Just type the number (up to 20).",
      { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "booking:start")]]) },
    );
    return;
  }

  const size = parseInt(val, 10);
  if (size < 1 || size > 20) {
    await ctx.editMessageText("Please pick a party size between 1 and 20.");
    return;
  }

  ctx.session.bookingFlow!.partySize = size;
  ctx.session.step = "booking:date";
  await showDatePicker(ctx);
});

// ── Manual party size (free text) ────────────────────────────────────

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "booking:party_size") return next();

  const size = parseInt(ctx.message.text.trim(), 10);
  if (isNaN(size) || size < 1 || size > 20) {
    await ctx.reply("Please enter a number between 1 and 20.");
    return;
  }

  ctx.session.bookingFlow!.partySize = size;
  ctx.session.step = "booking:date";
  await ctx.reply(`Got it — ${size} guests. Now pick a date.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back", "booking:start")]]),
  });
  // Then immediately show date picker via edit on the callback message
  // Actually since this is a fresh message not a callback, we can't edit.
  // Let's just send the date picker as a new message.
  await showDatePickerAsNew(ctx);
});

// ── Date selection ───────────────────────────────────────────────────

/** Returns the list of eligible dates (available + past lead time). */
async function getEligibleDates(tz: string): Promise<{ date: string; label: string }[]> {
  const store = getStore();
  const config = await store.getVenueConfig();
  const leadMs = config.leadTime * 60000;
  const nowMs = now().getTime();
  const results: { date: string; label: string }[] = [];

  for (let i = 1; i <= 14; i++) {
    const d = addDays(i, tz);
    // Parse date into ms for lead time check
    const [y, m, day] = d.split("-").map(Number);
    const dateStart = new Date(Date.UTC(y, m - 1, day)).getTime();

    // Skip if the entire day is before the lead-time window
    if (dateStart + 86400000 <= nowMs + leadMs) continue;

    const available = await store.getAvailableCapacity(d);
    if (available <= 0) continue;

    const label = formatDateDisplay(d, tz);
    results.push({ date: d, label });
  }
  return results;
}

// Show next 14 days as date buttons
async function showDatePicker(ctx: Ctx): Promise<void> {
  const store = getStore();
  const config = await store.getVenueConfig();
  const tz = config.timezone;

  const eligible = await getEligibleDates(tz);

  if (eligible.length === 0) {
    await ctx.editMessageText(
      "Sorry, no dates are available right now. Try again later.",
      { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]) },
    );
    return;
  }

  const rows = [];
  const dateButtons = eligible.map((e) =>
    inlineButton(e.label, `booking:date:${e.date}`),
  );

  // Show in 2-column layout
  for (let i = 0; i < dateButtons.length; i += 2) {
    rows.push(dateButtons.slice(i, i + 2));
  }

  rows.push([inlineButton("⬅️ Back to party size", "booking:start")]);

  await ctx.editMessageText("Pick a date for your booking:", {
    reply_markup: inlineKeyboard(rows),
  });
}

async function showDatePickerAsNew(ctx: Ctx): Promise<void> {
  const store = getStore();
  const config = await store.getVenueConfig();
  const tz = config.timezone;

  const eligible = await getEligibleDates(tz);

  if (eligible.length === 0) {
    await ctx.reply(
      "Sorry, no dates are available right now. Try again later.",
      { reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]) },
    );
    return;
  }

  const rows = [];
  const dateButtons = eligible.map((e) =>
    inlineButton(e.label, `booking:date:${e.date}`),
  );

  for (let i = 0; i < dateButtons.length; i += 2) {
    rows.push(dateButtons.slice(i, i + 2));
  }

  rows.push([inlineButton("⬅️ Back", "booking:start")]);

  await ctx.reply("Pick a date for your booking:", {
    reply_markup: inlineKeyboard(rows),
  });
}

function formatDateDisplay(dateStr: string, _tz: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${weekday} ${m}/${d}`;
}

composer.callbackQuery(/^booking:date:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const date = ctx.match[1];
  ctx.session.bookingFlow!.date = date;
  ctx.session.step = "booking:time";
  await showTimeSlots(ctx, date);
});

// ── Time slot selection ──────────────────────────────────────────────

async function showTimeSlots(ctx: Ctx, date: string): Promise<void> {
  const store = getStore();
  const partySize = ctx.session.bookingFlow!.partySize!;
  const availableSlots = await store.getAvailableSlots(date, partySize);

  if (availableSlots.length === 0) {
    await ctx.editMessageText("Sorry, no slots available on that date. Pick another day.", {
      reply_markup: inlineKeyboard([
        [inlineButton("⬅️ Pick another date", "booking:date")],
        [inlineButton("⬅️ Back to menu", "menu:main")],
      ]),
    });
    return;
  }

  // Show slots in 3-column layout
  const rows = [];
  for (let i = 0; i < availableSlots.length; i += 3) {
    rows.push(
      availableSlots.slice(i, i + 3).map((s) =>
        inlineButton(s, `booking:time:${s}`),
      ),
    );
  }

  rows.push([inlineButton("⬅️ Pick another date", "booking:date")]);

  await ctx.editMessageText(`Available times on ${date}:`, {
    reply_markup: inlineKeyboard(rows),
  });
}

// "Back to date" from time selection
composer.callbackQuery("booking:date", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.step = "booking:date";
  await showDatePicker(ctx);
});

composer.callbackQuery(/^booking:time:(\d{2}:\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const time = ctx.match[1];
  ctx.session.bookingFlow!.time = time;
  ctx.session.step = "booking:guest_info";
  await showGuestInfoPrompt(ctx);
});

// ── Guest info collection ────────────────────────────────────────────

async function showGuestInfoPrompt(ctx: Ctx): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  const needsName = owner.requiredGuestFields.name;
  const needsPhone = owner.requiredGuestFields.phone;
  const flow = ctx.session.bookingFlow!;

  let msg = `📋 Almost done!\n\n${flow.partySize} guests on ${flow.date} at ${flow.time}.`;
  const rows: ReturnType<typeof inlineButton>[][] = [];

  if (needsName || needsPhone) {
    msg += "\n\nThe owner asks for a few details.";
  }

  if (needsName) {
    msg += "\n\nWhat name should the booking be under?";
    rows.push([inlineButton("⬅️ Back", "booking:start")]);
  } else {
    msg += "\n\nWhat name should the booking be under? (optional)";
    rows.push([inlineButton("Skip name", "booking:name:skip")]);
  }

  ctx.session.step = "booking:guest_info";
  await ctx.editMessageText(msg, {
    reply_markup: inlineKeyboard(rows),
  });
}

composer.callbackQuery("booking:name:skip", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.bookingFlow!.guestName = undefined;
  await showPhonePrompt(ctx);
});

composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "booking:guest_info") return next();
  const flow = ctx.session.bookingFlow!;
  // If name hasn't been set yet, capture it
  if (flow.guestName === undefined || flow.guestName === "") {
    const name = ctx.message.text.trim();
    if (name.length < 1 || name.startsWith("/")) return next();
    flow.guestName = name;
    await ctx.reply(`Thanks, ${name}!`);
    await showPhonePrompt(ctx);
    return;
  }
  // If name is set and phone is not, capture phone
  if (flow.guestPhone === undefined) {
    const phone = ctx.message.text.trim();
    if (phone.startsWith("/")) return next();
    flow.guestPhone = phone;
    await ctx.reply(`Thanks! Phone: ${phone}`);
    await confirmBookingFromNewMsg(ctx);
    return;
  }
  return next();
});

async function showPhonePrompt(ctx: Ctx): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  const needsPhone = owner.requiredGuestFields.phone;
  const flow = ctx.session.bookingFlow!;

  let msg = "Got it! Do you want to add a phone number? (optional)";
  const rows: ReturnType<typeof inlineButton>[][] = [];

  if (needsPhone) {
    msg = "Please add a contact phone number for the booking.";
    rows.push([inlineButton("⬅️ Back", "booking:start")]);
  } else {
    rows.push([inlineButton("Skip phone", "booking:phone:skip")]);
  }

  ctx.session.step = "booking:guest_info";

  // Arrived from callback (edit) or text message (reply)?
  if (ctx.callbackQuery) {
    await ctx.editMessageText(msg, {
      reply_markup: inlineKeyboard(rows),
    });
  } else {
    await ctx.reply(msg, {
      reply_markup: inlineKeyboard(rows),
    });
  }
}

// Handle phone text input — after name is collected, if user types instead of tapping skip
composer.on("message:text", async (ctx, next) => {
  if (ctx.session.step !== "booking:guest_info") return next();
  const flow = ctx.session.bookingFlow!;
  // If we already have a name and phone is not yet set, capture the phone
  if (flow.guestName !== undefined && flow.guestName !== "" && flow.guestPhone === undefined) {
    flow.guestPhone = ctx.message.text.trim();
    ctx.session.step = "booking:confirm";
    await ctx.reply(`Thanks! Phone: ${flow.guestPhone}`);
    await confirmBookingFromNewMsg(ctx);
    return;
  }
  return next();
});

composer.callbackQuery("booking:phone:skip", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.bookingFlow!.guestPhone = undefined;
  await confirmBooking(ctx);
});

// ── Confirmation ─────────────────────────────────────────────────────

/** Confirm sent from a new message (not a callback edit). */
async function confirmBookingFromNewMsg(ctx: Ctx): Promise<void> {
  const store = getStore();
  const flow = ctx.session.bookingFlow!;

  // Double-check availability
  const partySize = flow.partySize!;
  const available = await store.getAvailableCapacity(flow.date!);
  if (partySize > available) {
    ctx.session.step = "booking:date";
    await ctx.reply(
      "Sorry, that slot was just taken. Pick another date or time.",
      {
        reply_markup: inlineKeyboard([
          [inlineButton("⬅️ Pick a date", "booking:date")],
          [inlineButton("⬅️ Back to menu", "menu:main")],
        ]),
      },
    );
    return;
  }

  ctx.session.step = "booking:confirm";
  const guestLine = flow.guestName
    ? `\nName: ${flow.guestName}${flow.guestPhone ? ` (${flow.guestPhone})` : ""}`
    : flow.guestPhone
      ? `\nPhone: ${flow.guestPhone}`
      : "";

  await ctx.reply(
    `Please confirm:\n\n` +
    `👥 ${flow.partySize} guests\n` +
    `📅 ${flow.date}\n` +
    `⏰ ${flow.time}${guestLine}`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("✅ Confirm", "booking:confirm:yes")],
        [inlineButton("Cancel", "booking:confirm:no")],
      ]),
    },
  );
}

async function confirmBooking(ctx: Ctx): Promise<void> {
  const store = getStore();
  const flow = ctx.session.bookingFlow!;

  // Double-check availability before confirming
  const partySize = flow.partySize!;
  const available = await store.getAvailableCapacity(flow.date!);
  if (partySize > available) {
    ctx.session.step = "booking:date";
    await ctx.editMessageText(
      "Sorry, that slot was just taken. Pick another date or time.",
      {
        reply_markup: inlineKeyboard([
          [inlineButton("⬅️ Pick a date", "booking:date")],
          [inlineButton("⬅️ Back to menu", "menu:main")],
        ]),
      },
    );
    return;
  }

  ctx.session.step = "booking:confirm";
  const guestLine = flow.guestName
    ? `\nName: ${flow.guestName}${flow.guestPhone ? ` (${flow.guestPhone})` : ""}`
    : flow.guestPhone
      ? `\nPhone: ${flow.guestPhone}`
      : "";

  await ctx.editMessageText(
    `Please confirm:\n\n` +
    `👥 ${flow.partySize} guests\n` +
    `📅 ${flow.date}\n` +
    `⏰ ${flow.time}${guestLine}`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("✅ Confirm", "booking:confirm:yes")],
        [inlineButton("Cancel", "booking:confirm:no")],
      ]),
    },
  );
}

composer.callbackQuery("booking:confirm:yes", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const flow = ctx.session.bookingFlow!;
  const partySize = flow.partySize!;

  // Use atomic confirmBooking to guard against race conditions
  const result = await store.confirmBooking({
    partySize,
    date: flow.date!,
    time: flow.time!,
    status: "confirmed",
    guestId: ctx.from!.id,
    guestInfo: {
      name: flow.guestName,
      phone: flow.guestPhone,
    },
    createdAt: now().toISOString(),
  });

  if (!result.success) {
    ctx.session.step = "booking:date";
    await ctx.editMessageText(
      "Sorry, that slot was just taken. Pick another date or time.",
      {
        reply_markup: inlineKeyboard([
          [inlineButton("⬅️ Pick a date", "booking:date")],
          [inlineButton("⬅️ Back to menu", "menu:main")],
        ]),
      },
    );
    return;
  }

  const ref = result.ref;

  // Schedule reminder
  try {
    const config = await store.getVenueConfig();
    await scheduleReminderRaw(
      ref,
      ctx.chat!.id,
      ctx.from!.id,
      flow.date!,
      flow.time!,
      partySize,
      config.reminderLeadTime,
    );
  } catch {
    // Non-fatal — reminder scheduling failure should never block confirmation
  }

  // Notify the owner
  try {
    await notifyNewBooking((c: number | string, t: string, o?: any) => ctx.api.sendMessage(c, t, o), ref);
  } catch {
    // Non-fatal
  }

  // Clear flow state
  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;

  await ctx.editMessageText(
    `✅ Booking confirmed!\n\n` +
    `Reference: \`${ref}\`\n` +
    `👥 ${partySize} guests\n` +
    `📅 ${flow.date} at ${flow.time}\n\n` +
    `We'll send you a reminder before your booking.`,
    { parse_mode: "MarkdownV2" },
  );
});

composer.callbackQuery("booking:confirm:no", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;
  await ctx.editMessageText("Booking cancelled. Tap 📅 Book a table to start again.", {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
  });
});

// ── Cancel booking flow ──────────────────────────────────────────────

registerMainMenuItem({ label: "Cancel a booking", data: "booking:cancel", order: 30 });

composer.callbackQuery("booking:cancel", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const userId = ctx.from!.id;
  const bookings = await store.getUserBookingsByStatus(userId, "confirmed");

  if (bookings.length === 0) {
    await ctx.editMessageText("You have no upcoming bookings to cancel.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  ctx.session.step = "cancelling";
  const rows = bookings.map((b) => [
    inlineButton(
      `${b.date} ${b.time} — ${b.partySize} guests`,
      `booking:cancel:${b.referenceCode}`,
    ),
  ]);
  rows.push([inlineButton("⬅️ Back to menu", "menu:main")]);

  await ctx.editMessageText("Which booking would you like to cancel?", {
    reply_markup: inlineKeyboard(rows),
  });
});

composer.callbackQuery(/^booking:cancel:([A-Z0-9-]+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const ref = ctx.match[1];
  const store = getStore();
  const booking = await store.getBooking(ref);

  if (!booking || booking.guestId !== ctx.from!.id) {
    await ctx.editMessageText("Couldn't find that booking.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  ctx.session.bookingFlow = { rescheduleRef: ref };
  ctx.session.step = "cancelling";

  await ctx.editMessageText(
    `Cancel this booking?\n\n` +
    `📅 ${booking.date} at ${booking.time}\n` +
    `👥 ${booking.partySize} guests`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("✅ Yes, cancel it", `booking:cancel:confirm:${ref}`)],
        [inlineButton("⬅️ Keep it", "booking:cancel:keep")],
      ]),
    },
  );
});

composer.callbackQuery(/^booking:cancel:confirm:([A-Z0-9-]+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const ref = ctx.match[1];
  const store = getStore();
  const ok = await store.updateBookingStatus(ref, "cancelled");

  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;

  if (!ok) {
    await ctx.editMessageText("Couldn't cancel that booking. Try again later.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  // Schedule reminder cancellation
  try {
    await cancelReminder(ref);
  } catch {
    // Non-fatal
  }

  // Notify the guest about the cancellation
  try {
    await notifyCancel((c: number | string, t: string, o?: any) => ctx.api.sendMessage(c, t, o), ref);
  } catch {
    // Non-fatal
  }

  // Clear guest info for privacy
  try {
    await store.clearGuestInfo(ref);
  } catch {
    // Non-fatal
  }

  await ctx.editMessageText(`✅ Booking ${ref} cancelled.`, {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
  });
});

composer.callbackQuery("booking:cancel:keep", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;
  await ctx.editMessageText("Your booking is still confirmed.", {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
  });
});

// ── Reschedule booking ───────────────────────────────────────────────

registerMainMenuItem({ label: "🔄 Reschedule", data: "booking:reschedule", order: 25 });

composer.callbackQuery("booking:reschedule", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const userId = ctx.from!.id;
  const bookings = await store.getUserBookingsByStatus(userId, "confirmed");

  if (bookings.length === 0) {
    await ctx.editMessageText("You have no upcoming bookings to reschedule.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  ctx.session.step = "reschedule:ref";
  const rows = bookings.map((b) => [
    inlineButton(
      `${b.date} ${b.time} — ${b.partySize} guests`,
      `booking:resched:${b.referenceCode}`,
    ),
  ]);
  rows.push([inlineButton("⬅️ Back to menu", "menu:main")]);

  await ctx.editMessageText("Which booking would you like to reschedule?", {
    reply_markup: inlineKeyboard(rows),
  });
});

composer.callbackQuery(/^booking:resched:([A-Z0-9-]+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const ref = ctx.match[1];
  const store = getStore();
  const booking = await store.getBooking(ref);

  if (!booking || booking.guestId !== ctx.from!.id) {
    await ctx.editMessageText("Couldn't find that booking.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  ctx.session.bookingFlow = {
    rescheduleRef: ref,
    partySize: booking.partySize,
    guestName: booking.guestInfo.name,
    guestPhone: booking.guestInfo.phone,
  };
  ctx.session.step = "reschedule:date";

  // Show date picker with lead-time check (matching getEligibleDates logic)
  const config = await store.getVenueConfig();
  const tz = config.timezone;
  const leadMs = config.leadTime * 60000;
  const nowMs = now().getTime();

  const rows = [];
  const dateButtons = [];

  for (let i = 1; i <= 14; i++) {
    const d = addDays(i, tz);
    if (d === booking.date) continue; // exclude current date

    // Lead-time check: skip dates before the lead-time window
    const [y, mon, day] = d.split("-").map(Number);
    const dateStart = new Date(Date.UTC(y, mon - 1, day)).getTime();
    if (dateStart + 86400000 <= nowMs + leadMs) continue;

    const available = await store.getAvailableCapacity(d);
    if (available < booking.partySize) continue;

    const label = formatDateDisplay(d, tz);
    dateButtons.push(inlineButton(label, `booking:resched:date:${d}`));
  }

  for (let i = 0; i < dateButtons.length; i += 2) {
    rows.push(dateButtons.slice(i, i + 2));
  }
  rows.push([inlineButton("⬅️ Back", "booking:reschedule")]);

  await ctx.editMessageText("Pick a new date:", {
    reply_markup: inlineKeyboard(rows),
  });
});

composer.callbackQuery(/^booking:resched:date:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const date = ctx.match[1];
  ctx.session.bookingFlow!.date = date;
  ctx.session.step = "reschedule:time";

  const store = getStore();
  const partySize = ctx.session.bookingFlow!.partySize!;
  const availableSlots = await store.getAvailableSlots(date, partySize);

  if (availableSlots.length === 0) {
    await ctx.editMessageText("No slots available on that date. Pick another.", {
      reply_markup: inlineKeyboard([
        [inlineButton("⬅️ Pick another date", "booking:reschedule")],
      ]),
    });
    return;
  }

  const rows = [];
  for (let i = 0; i < availableSlots.length; i += 3) {
    rows.push(
      availableSlots.slice(i, i + 3).map((s) =>
        inlineButton(s, `booking:resched:time:${s}`),
      ),
    );
  }
  rows.push([inlineButton("⬅️ Pick another date", "booking:reschedule")]);

  await ctx.editMessageText(`Available times on ${date}:`, {
    reply_markup: inlineKeyboard(rows),
  });
});

composer.callbackQuery(/^booking:resched:time:(\d{2}:\d{2})$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  const time = ctx.match[1];
  ctx.session.bookingFlow!.time = time;
  ctx.session.step = "reschedule:confirm";

  const flow = ctx.session.bookingFlow!;

  await ctx.editMessageText(
    `Confirm new time:\n\n` +
    `👥 ${flow.partySize} guests\n` +
    `📅 ${flow.date}\n` +
    `⏰ ${flow.time}`,
    {
      reply_markup: inlineKeyboard([
        [inlineButton("✅ Confirm reschedule", "booking:resched:confirm:yes")],
        [inlineButton("Cancel", "booking:resched:confirm:no")],
      ]),
    },
  );
});

composer.callbackQuery("booking:resched:confirm:yes", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const flow = ctx.session.bookingFlow!;
  const ref = flow.rescheduleRef!;

  // Reschedule using atomic index-move
  const updated = await store.rescheduleBooking(ref, flow.date!, flow.time!);
  if (!updated) {
    await ctx.editMessageText("Couldn't find the original booking.", {
      reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
    });
    return;
  }

  // Cancel old reminder and schedule a new one
  try {
    const config = await store.getVenueConfig();
    await cancelReminder(ref);
    await scheduleReminderRaw(
      ref,
      ctx.chat!.id,
      ctx.from!.id,
      flow.date!,
      flow.time!,
      flow.partySize!,
      config.reminderLeadTime,
    );
  } catch {
    // Non-fatal
  }

  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;

  await ctx.editMessageText(
    `✅ Booking rescheduled!\n\n` +
    `Reference: \`${ref}\`\n` +
    `👥 ${flow.partySize} guests\n` +
    `📅 New date: ${flow.date} at ${flow.time}`,
    { parse_mode: "MarkdownV2" },
  );
});

composer.callbackQuery("booking:resched:confirm:no", async (ctx) => {
  await ctx.answerCallbackQuery();
  ctx.session.step = "idle";
  ctx.session.bookingFlow = undefined;
  await ctx.editMessageText("Reschedule cancelled. Your booking is unchanged.", {
    reply_markup: inlineKeyboard([[inlineButton("⬅️ Back to menu", "menu:main")]]),
  });
});

// ── View my bookings ─────────────────────────────────────────────────

registerMainMenuItem({ label: "📋 My bookings", data: "booking:my", order: 20 });

composer.callbackQuery("booking:my", async (ctx) => {
  await ctx.answerCallbackQuery();
  const store = getStore();
  const userId = ctx.from!.id;
  const bookings = await store.getUserBookingsByStatus(userId, "confirmed");

  if (bookings.length === 0) {
    await ctx.editMessageText("You have no upcoming bookings — tap 📅 Book a table to make one.", {
      reply_markup: inlineKeyboard([
        [inlineButton("📅 Book a table", "booking:start")],
        [inlineButton("⬅️ Back to menu", "menu:main")],
      ]),
    });
    return;
  }

  const lines = bookings.map(
    (b, i) =>
      `${i + 1}\\. Reference: \`${b.referenceCode}\`\n` +
      `   👥 ${b.partySize} · 📅 ${b.date} at ${b.time}`,
  );

  await ctx.editMessageText(
    `📋 Your bookings:\n\n${lines.join("\n\n")}`,
    { parse_mode: "MarkdownV2" },
  );
});

export default composer;