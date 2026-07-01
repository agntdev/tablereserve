// Admin notification utilities — daily summaries and new-booking alerts.
// All DM sends are wrapped to tolerate 403 (blocked / never started).

import { getStore } from "./storage.js";
import { todayDate } from "./clock.js";

// grammY's Api<RawApi>.sendMessage signature is complex — accept a minimal
// sendMessage function directly.  Handlers pass ctx.api.sendMessage.bind(ctx.api).
type SendMessage = (chatId: number | string, text: string, opts?: Record<string, unknown>) => Promise<unknown>;

/**
 * Send today's capacity summary to the owner.
 * Call this at a scheduled time (e.g. morning) or on demand.
 */
export async function sendDailySummary(sendMessage: SendMessage): Promise<void> {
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
    await sendMessage(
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
export async function notifyNewBooking(sendMessage: SendMessage, ref: string): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  if (!owner.notificationPrefs.newBooking) return;
  if (!owner.telegramId) return;

  const booking = await store.getBooking(ref);
  if (!booking) return;

  try {
    await sendMessage(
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
 * Notify the guest that their booking was cancelled.
 */
export async function notifyCancel(sendMessage: SendMessage, ref: string): Promise<void> {
  const store = getStore();
  const booking = await store.getBooking(ref);
  if (!booking) return;

  try {
    await sendMessage(
      booking.guestId,
      `Your booking (${ref}) has been cancelled.\n\n` +
      `Tap /start to book again if you'd like.`,
    );
  } catch (err: any) {
    if (err?.error_code !== 403) {
      console.error("[cancel] failed to notify guest:", err);
    }
  }
}

/**
 * Notify the owner about a no-show.
 */
export async function notifyNoShow(sendMessage: SendMessage, ref: string): Promise<void> {
  const store = getStore();
  const owner = await store.getOwnerAccount();
  if (!owner.notificationPrefs.noShow) return;
  if (!owner.telegramId) return;

  const booking = await store.getBooking(ref);
  if (!booking) return;

  try {
    await sendMessage(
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