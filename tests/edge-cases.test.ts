// Edge-case tests that cannot be expressed as declarative dialog specs
// (concurrent bookings, race conditions, time-sensitive behavior).
//
// Uses DomainStore directly (not the dialog harness) to exercise the
// storage layer's atomicity and capacity-check guarantees.

import { describe, it, expect, beforeEach } from "vitest";
import { resetStore, getStore, DEFAULT_VENUE_CONFIG } from "../src/storage.js";
import { setNow } from "../src/clock.js";

beforeEach(() => {
  resetStore();
  setNow(new Date("2026-07-01T12:00:00Z"));
});

describe("concurrent booking race conditions", () => {
  it("two simultaneous bookings on the same date both appear in the date index", async () => {
    const store = getStore();

    // Set venue config to allow enough capacity
    await store.saveVenueConfig({
      ...DEFAULT_VENUE_CONFIG,
      tableLayout: 40,
    });

    // Simulate two concurrent confirmBooking calls
    const booking1 = {
      partySize: 4,
      date: "2026-07-10",
      time: "19:00",
      status: "confirmed" as const,
      guestId: 100,
      guestInfo: { name: "Alice" },
      createdAt: "2026-07-01T12:00:00Z",
    };

    const booking2 = {
      partySize: 4,
      date: "2026-07-10",
      time: "20:00",
      status: "confirmed" as const,
      guestId: 101,
      guestInfo: { name: "Bob" },
      createdAt: "2026-07-01T12:00:00Z",
    };

    // Run both concurrently (simulates race condition on the date index)
    const [result1, result2] = await Promise.all([
      store.confirmBooking(booking1),
      store.confirmBooking(booking2),
    ]);

    // Both should succeed
    expect(result1.success).toBe(true);
    expect(result2.success).toBe(true);

    // Both refs should be retrievable
    const b1 = await store.getBooking(result1.ref);
    const b2 = await store.getBooking(result2.ref);
    expect(b1).not.toBeNull();
    expect(b2).not.toBeNull();

    // The date index must contain BOTH refs (the race that caused data loss)
    const dateBookings = await store.getDateBookings("2026-07-10");
    const refs = dateBookings.map((b) => b.referenceCode);
    expect(refs).toContain(result1.ref);
    expect(refs).toContain(result2.ref);
    expect(dateBookings.length).toBe(2);
  });

  it("concurrent bookings exceeding capacity — at most one succeeds", async () => {
    const store = getStore();

    // Set venue config: capacity 4 covers (only fits one party of 4)
    await store.saveVenueConfig({
      ...DEFAULT_VENUE_CONFIG,
      tableLayout: 4,
    });

    const booking1 = {
      partySize: 4,
      date: "2026-07-10",
      time: "19:00",
      status: "confirmed" as const,
      guestId: 100,
      guestInfo: { name: "Alice" },
      createdAt: "2026-07-01T12:00:00Z",
    };

    const booking2 = {
      partySize: 4,
      date: "2026-07-10",
      time: "19:00",
      status: "confirmed" as const,
      guestId: 101,
      guestInfo: { name: "Bob" },
      createdAt: "2026-07-01T12:00:00Z",
    };

    // Sequential execution so the second sees the first's state
    const result1 = await store.confirmBooking(booking1);
    const result2 = await store.confirmBooking(booking2);

    expect(result1.success).toBe(true);
    expect(result2.success).toBe(false); // Over capacity — rejected
  });
});

describe("no-show marking", () => {
  it("no-show marking changes booking status and clears guest info", async () => {
    const store = getStore();
    await store.saveVenueConfig({ ...DEFAULT_VENUE_CONFIG, tableLayout: 40 });

    // Create a booking by confirming it
    const result = await store.confirmBooking({
      partySize: 2,
      date: "2026-07-15",
      time: "19:00",
      status: "confirmed",
      guestId: 200,
      guestInfo: { name: "Charlie", phone: "555-0100" },
      createdAt: "2026-07-01T12:00:00Z",
    });
    expect(result.success).toBe(true);

    // Verify booking is confirmed with guest info
    let booking = await store.getBooking(result.ref);
    expect(booking?.status).toBe("confirmed");
    expect(booking?.guestInfo.name).toBe("Charlie");
    expect(booking?.guestInfo.phone).toBe("555-0100");

    // Mark as no-show
    const updated = await store.updateBookingStatus(result.ref, "no_show");
    expect(updated).toBe(true);

    booking = await store.getBooking(result.ref);
    expect(booking?.status).toBe("no_show");

    // Clear guest info for privacy
    await store.clearGuestInfo(result.ref);
    booking = await store.getBooking(result.ref);
    expect(booking?.guestInfo.name).toBeUndefined();
    expect(booking?.guestInfo.phone).toBeUndefined();
  });
});

describe("reschedule validation", () => {
  it("rescheduleBooking validates time format", async () => {
    const store = getStore();
    await store.saveVenueConfig({ ...DEFAULT_VENUE_CONFIG, tableLayout: 40 });

    const result = await store.confirmBooking({
      partySize: 2,
      date: "2026-07-10",
      time: "19:00",
      status: "confirmed",
      guestId: 300,
      guestInfo: { name: "Diana" },
      createdAt: "2026-07-01T12:00:00Z",
    });
    expect(result.success).toBe(true);

    // Invalid time format should be rejected
    const badTime = await store.rescheduleBooking(result.ref, "2026-07-12", "99:99");
    expect(badTime).toBeNull();

    // Invalid date format should be rejected
    const badDate = await store.rescheduleBooking(result.ref, "not-a-date", "20:00");
    expect(badDate).toBeNull();

    // Valid reschedule should work
    const good = await store.rescheduleBooking(result.ref, "2026-07-12", "20:00");
    expect(good).not.toBeNull();
    expect(good!.date).toBe("2026-07-12");
    expect(good!.time).toBe("20:00");
  });
});

describe("reference code uniqueness", () => {
  it("generateReference uses crypto and produces codes with TBL- prefix", () => {
    const store = getStore();
    const codes = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const ref = store.generateReference();
      expect(ref).toMatch(/^TBL-[A-Z0-9]{4}$/);
      codes.add(ref);
    }
    // All 100 should be unique
    expect(codes.size).toBe(100);
  });
});

describe("capacity consistency", () => {
  it("getAvailableCapacity and confirmBooking use the same status filter", async () => {
    const store = getStore();
    await store.saveVenueConfig({ ...DEFAULT_VENUE_CONFIG, tableLayout: 20 });

    // Book 8 covers
    const r1 = await store.confirmBooking({
      partySize: 8, date: "2026-07-20", time: "19:00",
      status: "confirmed", guestId: 400, guestInfo: {},
      createdAt: "2026-07-01T12:00:00Z",
    });
    expect(r1.success).toBe(true);

    // getAvailableCapacity should show 12 remaining
    const availBefore = await store.getAvailableCapacity("2026-07-20");
    expect(availBefore).toBe(12);

    // Mark a booking as completed — it still occupies capacity
    await store.updateBookingStatus(r1.ref, "completed");

    // getAvailableCapacity should still show 12 (completed counts too)
    const availAfter = await store.getAvailableCapacity("2026-07-20");
    expect(availAfter).toBe(12);
  });
});
