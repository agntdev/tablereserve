// Admin notification utilities — daily summaries and new-booking alerts.
// All DM sends are wrapped to tolerate 403 (blocked / never started).

import type { Bot } from "grammy";
import type { Ctx } from "./bot.js";
import { getStore } from "./storage.js";
import { todayDate } from "./clock.js";

/**
 * Send today's capacity summary to the owner.
 * Call this at a scheduled time (e.g. morning) or on demand.
 */
export async function sendDailySummary(bot: Bot<Ctx>): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  if (!owner.notificationPrefs.dailySummary) return;
  if (!owner.telegramId) return;

  const config = await store.getVenueConfig();
  const today = todayDate(config.timezone);
  const bookings = await store.getDateBookingsByStatus(today, "confirmed");
  const totalBooked = bookings.reduce((s, b) => s + b.partySize, 0);
  const capacity = config.tableLayout;
  const pct = capacity > 0 ? Math.round((totalBooked / capacity) * 100) : 0;

  try {
    await bot.api.sendMessage(
      owner.telegramId,
      `📊 Daily Summary — ${today}\n\n` +
      `📋 ${bookings.length} booking(s)\n` +
      `👥 ${totalBooked}/${capacity} covers booked (${pct}% full)`,
    );
  } catch (err: any) {
    if (err?.error_code !== 403) {
      console.error("[daily-summary] failed to send:", err);
    }
  }
}

/**
 * Notify the owner about a new booking.
 */
export async function notifyNewBooking(bot: Bot<Ctx>, ref: string): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  if (!owner.notificationPrefs.newBooking) return;
  if (!owner.telegramId) return;

  const booking = await store.getBooking(ref);
  if (!booking) return;

  try {
    await bot.api.sendMessage(
      owner.telegramId,
      `🆕 New booking!\n\n` +
      `Reference: ${ref}\n` +
      `👥 ${booking.partySize} guests\n` +
      `📅 ${booking.date} at ${booking.time}`,
    );
  } catch (err: any) {
    if (err?.error_code !== 403) {
      console.error("[new-booking] failed to notify owner:", err);
    }
  }
}

/**
 * Notify the owner about a no-show.
 */
export async function notifyNoShow(bot: Bot<Ctx>, ref: string): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  if (!owner.notificationPrefs.noShow) return;
  if (!owner.telegramId) return;

  const booking = await store.getBooking(ref);
  if (!booking) return;

  try {
    await bot.api.sendMessage(
      owner.telegramId,
      `🚫 No-show registered\n\n` +
      `Reference: ${ref}\n` +
      `👥 ${booking.partySize} guests\n` +
      `📅 ${booking.date} at ${booking.time}`,
    );
  } catch (err: any) {
    if (err?.error_code !== 403) {
      console.error("[no-show] failed to notify owner:", err);
    }
  }
}