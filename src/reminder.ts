// Reminder scheduler for pre-booking notifications.
// Stores scheduled reminders in the persistent store and provides a
// check-and-send function that the runtime calls periodically.
// All DM sends are wrapped to tolerate 403 (blocked / never started).

import type { Bot } from "grammy";
import type { Ctx } from "./bot.js";
import {
  resolveSessionStorage,
  defaultRedisStorage,
} from "./toolkit/index.js";
import { now } from "./clock.js";

const REMINDER_INDEX_KEY = "reminders:all";
const REMINDER_PREFIX = "reminder:";

export interface ScheduledReminder {
  bookingRef: string;
  chatId: number;
  userId: number;
  sendAt: number; // unix ms
  date: string;
  time: string;
  partySize: number;
  sent: boolean;
}

// ── Raw string store adapter ─────────────────────────────────────────
// StorageAdapter<T> requires T extends object, so we wrap with { v: string }.

function makeRawStore() {
  const raw = resolveSessionStorage<{ v: string }>(undefined, process.env, (url) =>
    defaultRedisStorage<{ v: string }>(url),
  );
  return {
    read: async (key: string): Promise<string | null> => {
      const r = await raw.read(key);
      return r?.v ?? null;
    },
    write: async (key: string, value: string): Promise<void> => {
      await raw.write(key, { v: value });
    },
    delete: async (key: string): Promise<void> => {
      await raw.delete(key);
    },
  };
}

type RawStore = ReturnType<typeof makeRawStore>;

let _st: RawStore | null = null;
function st(): RawStore {
  if (!_st) _st = makeRawStore();
  return _st;
}

/** For testing: reset the store singleton. */
export function resetReminderStore(): void {
  _st = null;
}

async function saveReminder(r: ScheduledReminder): Promise<void> {
  const s = st();
  await s.write(REMINDER_PREFIX + r.bookingRef, JSON.stringify(r));

  // Atomic add-to-index with verify-retry loop — prevents concurrent saves from
  // clobbering each other (mirrors addToIndexAtomically in storage.ts).
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await s.read(REMINDER_INDEX_KEY);
    let list: string[] = raw ? JSON.parse(raw) : [];
    if (list.includes(r.bookingRef)) return; // already present
    list.push(r.bookingRef);
    list.sort(); // deterministic order prevents false conflict below
    await s.write(REMINDER_INDEX_KEY, JSON.stringify(list));

    // Verify: re-read and check our ref is still in the list
    const verifyRaw = await s.read(REMINDER_INDEX_KEY);
    const verifyList: string[] = verifyRaw ? JSON.parse(verifyRaw) : [];
    if (verifyList.includes(r.bookingRef)) return;

    // Our write was clobbered — retry
  }
}

async function getAllReminders(): Promise<ScheduledReminder[]> {
  const s = st();
  const raw = await s.read(REMINDER_INDEX_KEY);
  if (!raw) return [];
  const refs: string[] = JSON.parse(raw);
  const results: ScheduledReminder[] = [];
  for (const ref of refs) {
    const r = await s.read(REMINDER_PREFIX + ref);
    if (r) {
      try { results.push(JSON.parse(r)); } catch { /* skip corrupt */ }
    }
  }
  return results;
}

async function markReminderSent(ref: string): Promise<void> {
  const s = st();
  const raw = await s.read(REMINDER_PREFIX + ref);
  if (!raw) return;
  const r: ScheduledReminder = JSON.parse(raw);
  r.sent = true;
  await s.write(REMINDER_PREFIX + ref, JSON.stringify(r));
}

// ── Schedule (save only, no bot needed) ──────────────────────────────

/**
 * scheduleReminderRaw persists a reminder for future delivery.
 * The caller (e.g. a booking handler) doesn't need the bot reference;
 * the poller (checkAndSendReminders) sends due reminders later.
 */
export async function scheduleReminderRaw(
  bookingRef: string,
  chatId: number,
  userId: number,
  date: string,
  time: string,
  partySize: number,
  reminderMinutesBefore: number,
): Promise<void> {
  const [h, m] = time.split(":").map(Number);
  const [y, mon, d] = date.split("-").map(Number);
  const bookingTime = new Date(Date.UTC(y, mon - 1, d, h, m));
  const sendAt = bookingTime.getTime() - reminderMinutesBefore * 60000;

  if (sendAt <= now().getTime()) {
    // Already past reminder time — skip (poller won't re-check)
    return;
  }

  const reminder: ScheduledReminder = {
    bookingRef,
    chatId,
    userId,
    sendAt,
    date,
    time,
    partySize,
    sent: false,
  };
  await saveReminder(reminder);
}

/**
 * Cancel (delete) a scheduled reminder by booking ref.
 * Uses a verify-retry loop on the index to prevent concurrent saves from
 * clobbering the removal (mirrors addToIndexAtomically in storage.ts).
 */
export async function cancelReminder(ref: string): Promise<void> {
  const s = st();

  // Atomically remove from index with verify-retry loop
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await s.read(REMINDER_INDEX_KEY);
    if (!raw) break; // no index to update
    const list: string[] = JSON.parse(raw);
    const idx = list.indexOf(ref);
    if (idx < 0) break; // already gone — done

    list.splice(idx, 1);
    list.sort(); // deterministic order prevents false conflict in verify step
    await s.write(REMINDER_INDEX_KEY, JSON.stringify(list));

    // Verify: re-read and check our ref is gone
    const verifyRaw = await s.read(REMINDER_INDEX_KEY);
    const verifyList: string[] = verifyRaw ? JSON.parse(verifyRaw) : [];
    if (!verifyList.includes(ref)) break;

    // Our write was clobbered — retry
  }

  // Delete the reminder record
  await s.delete(REMINDER_PREFIX + ref);
}

async function sendReminderMessage(
  bot: Bot<Ctx>,
  chatId: number,
  bookingRef: string,
  date: string,
  time: string,
  partySize: number,
): Promise<void> {
  try {
    await bot.api.sendMessage(
      chatId,
      `🔔 Reminder: you have a booking today!\n\n` +
      `Reference: ${bookingRef}\n` +
      `👥 ${partySize} guests\n` +
      `📅 ${date} at ${time}\n\n` +
      `See you soon! 🍽️`,
    );
  } catch (err: any) {
    // Tolerate 403 — user blocked the bot or never started it
    if (err?.error_code !== 403) {
      console.error(`[reminder] failed to send reminder for ${bookingRef}:`, err);
    }
  }
}

// ── Check & Send (called by the poller) ──────────────────────────────

export async function checkAndSendReminders(bot: Bot<Ctx>): Promise<number> {
  const all = await getAllReminders();
  const due = all.filter((r) => !r.sent && r.sendAt <= now().getTime());
  let sent = 0;
  for (const r of due) {
    await sendReminderMessage(bot, r.chatId, r.bookingRef, r.date, r.time, r.partySize);
    await markReminderSent(r.bookingRef);
    sent++;
  }
  return sent;
}

/** Start a periodic check every `intervalMs`. Returns the interval handle. */
export function startReminderPoller(
  bot: Bot<Ctx>,
  intervalMs = 60000,
): ReturnType<typeof setInterval> {
  const h = setInterval(() => {
    checkAndSendReminders(bot).catch((err) =>
      console.error("[reminder] poll error:", err),
    );
  }, intervalMs);
  h.unref?.();
  return h;
}