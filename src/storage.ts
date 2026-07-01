// Domain data persistence for TableReserve.
// Uses the same StorageAdapter resolution as the toolkit, so in production it's
// Redis-backed (when REDIS_URL is set) and in dev/test it's in-memory.
// Never enumerates the keyspace — reads through explicit index records.

import type { StorageAdapter } from "grammy";
import {
  MemorySessionStorage,
  defaultRedisStorage,
  resolveSessionStorage,
} from "./toolkit/index.js";
import { now } from "./clock.js";

// ── Data types ──────────────────────────────────────────────────────

export interface OpeningHours {
  open: string; // "09:00"
  close: string; // "22:00"
}

export interface VenueConfig {
  openingHours: OpeningHours;
  sittingDuration: number; // minutes
  tableLayout: number; // max total covers
  leadTime: number; // minutes advance notice required
  reminderLeadTime: number; // minutes before booking to remind
  timezone: string;
}

export const DEFAULT_VENUE_CONFIG: VenueConfig = {
  openingHours: { open: "09:00", close: "22:00" },
  sittingDuration: 120,
  tableLayout: 40,
  leadTime: 120,
  reminderLeadTime: 60,
  timezone: "UTC",
};

export interface GuestInfo {
  name?: string;
  phone?: string;
}

export type BookingStatus = "confirmed" | "cancelled" | "no_show" | "completed";

export interface Booking {
  referenceCode: string;
  partySize: number;
  date: string; // "YYYY-MM-DD"
  time: string; // "HH:MM"
  status: BookingStatus;
  guestId: number; // Telegram user id
  guestInfo: GuestInfo;
  createdAt: string;
}

export interface OwnerAccount {
  telegramId: number;
  notificationPrefs: {
    newBooking: boolean;
    noShow: boolean;
    dailySummary: boolean;
  };
  requiredGuestFields: {
    name: boolean;
    phone: boolean;
  };
}

export const DEFAULT_OWNER_ACCOUNT: OwnerAccount = {
  telegramId: 0, // unset — first /admin caller becomes owner
  notificationPrefs: { newBooking: true, noShow: true, dailySummary: true },
  requiredGuestFields: { name: false, phone: false },
};

// ── Domain store ─────────────────────────────────────────────────────
// Key convention (no keyspace scans — use explicit indices):
//   booking:ref:<refCode>        → JSON.stringify(Booking)
//   booking:user:<userId>        → JSON.stringify(string[])  — ref codes
//   booking:date:<date>          → JSON.stringify(string[])  — ref codes
//   venue_config:main            → JSON.stringify(VenueConfig)
//   owner_account:main           → JSON.stringify(OwnerAccount)

const REF_PREFIX = "booking:ref:";
const USER_INDEX_PREFIX = "booking:user:";
const DATE_INDEX_PREFIX = "booking:date:";
const VENUE_CONFIG_KEY = "venue_config:main";
const OWNER_ACCOUNT_KEY = "owner_account:main";

export class DomainStore {
  constructor(public readonly store: StorageAdapter<string>) {}

  // ── Booking CRUD ────────────────────────────────────────────────

  async getBooking(ref: string): Promise<Booking | null> {
    const raw = await this.store.read(REF_PREFIX + ref);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Booking;
    } catch {
      return null;
    }
  }

  async saveBooking(booking: Booking): Promise<void> {
    // Write the record
    await this.store.write(REF_PREFIX + booking.referenceCode, JSON.stringify(booking));
    // Update user index
    await this.addToIndex(USER_INDEX_PREFIX + booking.guestId, booking.referenceCode);
    // Update date index
    await this.addToIndex(DATE_INDEX_PREFIX + booking.date, booking.referenceCode);
  }

  /**
   * Confirm a new booking with an atomicity guard: writes the booking,
   * then verifies capacity hasn't been exceeded (handles concurrent
   * booking attempts by checking the final state and reverting if over).
   * Returns { success, ref }.
   */
  async confirmBooking(booking: Omit<Booking, "referenceCode">): Promise<{ success: boolean; ref: string }> {
    const ref = this.generateReference();
    const full: Booking = { ...booking, referenceCode: ref };
    const dateKey = DATE_INDEX_PREFIX + full.date;

    // 1. Tentatively write the booking record
    await this.store.write(REF_PREFIX + ref, JSON.stringify(full));

    // 2. Add to date index
    const raw = await this.store.read(dateKey);
    let list: string[] = raw ? JSON.parse(raw) : [];
    list.push(ref);
    await this.store.write(dateKey, JSON.stringify(list));

    // 3. Verify: re-read all bookings for this date and check capacity
    const config = await this.getVenueConfig();
    const freshRaw = await this.store.read(dateKey);
    const freshList: string[] = freshRaw ? JSON.parse(freshRaw) : [];
    const allDateBookings = await this.resolveBookings(freshList);
    const usedCapacity = allDateBookings
      .filter((b) => b.status === "confirmed" || b.status === "completed")
      .reduce((s, b) => s + b.partySize, 0);

    if (usedCapacity > config.tableLayout) {
      // Over capacity — revert: remove from date index and cancel the booking
      await this.removeFromIndex(dateKey, ref);
      full.status = "cancelled";
      await this.store.write(REF_PREFIX + ref, JSON.stringify(full));
      return { success: false, ref };
    }

    // 4. Add to user index
    await this.addToIndex(USER_INDEX_PREFIX + full.guestId, ref);
    return { success: true, ref };
  }

  /**
   * Reschedule a booking: updates date/time, moves the date-index entry
   * from the old date to the new date, and returns the updated booking.
   * The caller is responsible for re-scheduling the reminder.
   */
  async rescheduleBooking(ref: string, newDate: string, newTime: string): Promise<Booking | null> {
    const booking = await this.getBooking(ref);
    if (!booking) return null;
    const oldDate = booking.date;
    booking.date = newDate;
    booking.time = newTime;
    await this.store.write(REF_PREFIX + ref, JSON.stringify(booking));
    // Move index entry
    await this.removeFromIndex(DATE_INDEX_PREFIX + oldDate, ref);
    await this.addToIndex(DATE_INDEX_PREFIX + newDate, ref);
    return booking;
  }

  async updateBookingStatus(ref: string, status: BookingStatus): Promise<boolean> {
    const booking = await this.getBooking(ref);
    if (!booking) return false;
    booking.status = status;
    await this.store.write(REF_PREFIX + ref, JSON.stringify(booking));
    return true;
  }

  async getUserBookings(userId: number): Promise<Booking[]> {
    const refs = await this.readIndex(USER_INDEX_PREFIX + userId);
    return this.resolveBookings(refs);
  }

  async getUserBookingsByStatus(userId: number, ...statuses: BookingStatus[]): Promise<Booking[]> {
    const all = await this.getUserBookings(userId);
    return all.filter((b) => statuses.includes(b.status));
  }

  async getDateBookings(date: string): Promise<Booking[]> {
    const refs = await this.readIndex(DATE_INDEX_PREFIX + date);
    return this.resolveBookings(refs);
  }

  async getDateBookingsByStatus(date: string, ...statuses: BookingStatus[]): Promise<Booking[]> {
    const all = await this.getDateBookings(date);
    return all.filter((b) => statuses.includes(b.status));
  }

  async getAllBookingsForAdmin(): Promise<Booking[]> {
    // We don't have a "all bookings" index to avoid keyspace scan.
    // Admin views are date-scoped (today, specific date) or user-scoped.
    // For a full listing we'd paginate by known date range.
    // Since we shouldn't scan, return empty and let admin use date views.
    return [];
  }

  // ── Venue config ─────────────────────────────────────────────────

  async getVenueConfig(): Promise<VenueConfig> {
    const raw = await this.store.read(VENUE_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_VENUE_CONFIG };
    try {
      return JSON.parse(raw) as VenueConfig;
    } catch {
      return { ...DEFAULT_VENUE_CONFIG };
    }
  }

  async saveVenueConfig(config: VenueConfig): Promise<void> {
    await this.store.write(VENUE_CONFIG_KEY, JSON.stringify(config));
  }

  // ── Owner account ────────────────────────────────────────────────

  async getOwnerAccount(): Promise<OwnerAccount> {
    const raw = await this.store.read(OWNER_ACCOUNT_KEY);
    if (!raw) return { ...DEFAULT_OWNER_ACCOUNT };
    try {
      return JSON.parse(raw) as OwnerAccount;
    } catch {
      return { ...DEFAULT_OWNER_ACCOUNT };
    }
  }

  async saveOwnerAccount(account: OwnerAccount): Promise<void> {
    await this.store.write(OWNER_ACCOUNT_KEY, JSON.stringify(account));
  }

  async isOwner(userId: number): Promise<boolean> {
    const acc = await this.getOwnerAccount();
    return acc.telegramId === userId;
  }

  async registerOwner(userId: number): Promise<OwnerAccount> {
    const acc = await this.getOwnerAccount();
    acc.telegramId = userId;
    await this.saveOwnerAccount(acc);
    return acc;
  }

  // ── Capacity / availability ──────────────────────────────────────

  async getBookedCapacity(date: string): Promise<number> {
    const bookings = await this.getDateBookingsByStatus(date, "confirmed");
    return bookings.reduce((sum, b) => sum + b.partySize, 0);
  }

  async getAvailableCapacity(date: string): Promise<number> {
    const config = await this.getVenueConfig();
    const booked = await this.getBookedCapacity(date);
    return Math.max(0, config.tableLayout - booked);
  }

  /** Generate available time slots for a given date, excluding times that
   *  would conflict with existing bookings (non-overlapping sitting windows)
   *  or fall within the minimum lead time. Capacity check is scoped to
   *  overlapping time windows only — a booking at 09:00 does not consume
   *  capacity from a booking at 18:00. */
  async getAvailableSlots(date: string, partySize: number): Promise<string[]> {
    const config = await this.getVenueConfig();
    const [openH, openM] = config.openingHours.open.split(":").map(Number);
    const [closeH, closeM] = config.openingHours.close.split(":").map(Number);
    const openMinutes = openH * 60 + openM;
    const closeMinutes = closeH * 60 + closeM;
    const duration = config.sittingDuration;
    const leadMs = config.leadTime * 60000;
    const nowMs = now().getTime();

    // Build all possible slots at 30-min intervals
    const allSlots: string[] = [];
    for (let m = openMinutes; m + duration <= closeMinutes; m += 30) {
      const hh = String(Math.floor(m / 60)).padStart(2, "0");
      const mm = String(m % 60).padStart(2, "0");
      allSlots.push(`${hh}:${mm}`);
    }

    // Get confirmed bookings for this date
    const bookings = await this.getDateBookingsByStatus(date, "confirmed");

    // Remove slots that overlap with existing bookings or exceed capacity
    // at the same time window
    const available = allSlots.filter((slot) => {
      const [sH, sM] = slot.split(":").map(Number);
      const slotStart = sH * 60 + sM;
      const slotEnd = slotStart + duration;

      // Check lead time: for "today", slot must be at least leadTime minutes away
      const [y, m, d] = date.split("-").map(Number);
      const slotDate = new Date(Date.UTC(y, m - 1, d, sH, sM));
      if (slotDate.getTime() <= nowMs + leadMs) return false;

      // Find overlapping bookings (those whose time window intersects this slot)
      const overlapping = bookings.filter((b) => {
        const [bH, bM] = b.time.split(":").map(Number);
        const bStart = bH * 60 + bM;
        const bEnd = bStart + duration;
        return slotStart < bEnd && slotEnd > bStart;
      });

      // Check capacity within the overlapping window only
      const overlappingCapacity = overlapping.reduce((s, b) => s + b.partySize, 0);
      const remaining = config.tableLayout - overlappingCapacity;
      if (partySize > remaining) return false;

      return true;
    });

    return available;
  }

  // ── Reference code generation ─────────────────────────────────────

  generateReference(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "TBL-";
    for (let i = 0; i < 4; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  // ── Private helpers ──────────────────────────────────────────────

  private async addToIndex(key: string, value: string): Promise<void> {
    const raw = await this.store.read(key);
    let list: string[] = [];
    if (raw) {
      try {
        list = JSON.parse(raw);
      } catch {
        list = [];
      }
    }
    if (!list.includes(value)) {
      list.push(value);
      await this.store.write(key, JSON.stringify(list));
    }
  }

  private async readIndex(key: string): Promise<string[]> {
    const raw = await this.store.read(key);
    if (!raw) return [];
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  private async removeFromIndex(key: string, value: string): Promise<void> {
    const raw = await this.store.read(key);
    if (!raw) return;
    try {
      let list: string[] = JSON.parse(raw);
      const idx = list.indexOf(value);
      if (idx >= 0) {
        list = list.filter((v) => v !== value);
        await this.store.write(key, JSON.stringify(list));
      }
    } catch {
      // corrupt index — leave it alone
    }
  }

  private async resolveBookings(refs: string[]): Promise<Booking[]> {
    const results: Booking[] = [];
    for (const ref of refs) {
      const b = await this.getBooking(ref);
      if (b) results.push(b);
    }
    return results;
  }
}

// ── Singleton ────────────────────────────────────────────────────────
// In production (REDIS_URL set) uses Redis; in dev/test uses MemorySessionStorage.
// Exported so tests can reset it.

let _store: DomainStore | null = null;

export function getStore(): DomainStore {
  if (!_store) {
    // Wrap in a wrapper object to satisfy the `object` constraint
    const adapter = resolveSessionStorage<{ v: string }>(undefined, process.env, (url) =>
      defaultRedisStorage<{ v: string }>(url),
    );
    // Adapt the wrapped adapter to store raw strings
    const raw: StorageAdapter<string> = {
      read: async (key) => {
        const r = await adapter.read(key);
        return r?.v;
      },
      write: (key, value) => adapter.write(key, { v: value }),
      delete: (key) => adapter.delete(key),
    };
    _store = new DomainStore(raw);
  }
  return _store;
}

/** Reset the store singleton — for testing only. */
export function resetStore(): void {
  _store = null;
}
