# TableReserve Restaurant Booking Bot — Bot specification

**Archetype:** booking

**Voice:** friendly and concise — write every user-facing message, button label, error, and empty state in this voice.

Telegram bot for guests to book, reschedule, and cancel restaurant tables with real-time availability. Restaurant owners configure venue settings, view bookings, and manage no-shows. All guest data remains private with no payment handling.

> This is the complete contract for the bot. Implement EVERY entry point, flow, feature, integration, and edge case below. The completeness review checks the bot against this document after each build pass.

## Primary audience

- Restaurant guests
- Restaurant owners/managers

## Success criteria

- Guests receive instant booking confirmation with reference code
- Owners can view today's capacity at a glance
- Automated reminders sent to guests before bookings
- No double-bookings due to real-time availability checks

## Entry points

Every feature must be reachable from the bot's command/button surface (button-first; only /start and /help are slash commands).

- **/start** (command, actor: user, command: /start) — Open main menu with booking options
- **Make Reservation** (button, actor: user, callback: booking:start) — Initiate new table reservation flow
  - inputs: party size, date, time
  - outputs: confirmation code, booking details
- **/admin** (command, actor: owner, command: /admin) — Open owner admin dashboard
  - inputs: authentication check
  - outputs: admin menu options

## Flows

### New Booking
_Trigger:_ booking:start

1. Request party size selection (buttons + manual entry)
2. Display available dates (calendar UI)
3. Show time slots based on venue config and availability
4. Collect optional guest info (name/phone)
5. Generate confirmation with reference code
6. Schedule pre-booking reminder

_Data touched:_ booking, venue_config, table_inventory

### Reschedule Booking
_Trigger:_ booking:reschedule

1. Validate existing booking
2. Recompute available dates excluding current booking date
3. Show updated time slots (excluding current slot)
4. Update booking with new details

_Data touched:_ booking, table_inventory

### Admin Dashboard
_Trigger:_ /admin

1. Authenticate owner
2. Display paginated booking list
3. Show today's capacity summary
4. Handle no-show marking
5. Update venue configuration

_Data touched:_ venue_config, booking, owner_account

## Data entities

Durable data (must survive a restart) uses the toolkit's persistent store, never in-memory maps.

- **venue_config** _(retention: persistent)_ — Restaurant operating parameters
  - fields: opening_hours, sitting_duration, table_layout, lead_time, reminder_lead_time
- **booking** _(retention: persistent)_ — Confirmed table reservations
  - fields: reference_code, party_size, datetime, status, guest_info, table_assignment
- **owner_account** _(retention: persistent)_ — Admin access and preferences
  - fields: telegram_id, notification_prefs, required_guest_fields

## Integrations

- **Telegram** (required) — Bot API messaging and notifications
Call external APIs against their real contract (correct endpoints, ids, params); credentials from env. Do not fake responses.

## Owner controls

- Update opening hours and table inventory
- Configure required guest information fields
- Set booking lead time and reminder timing
- View and mark no-shows
- Request daily booking summaries

## Notifications

- Pre-booking reminders to guests
- Booking confirmation/cancellation notifications
- Admin alerts for new bookings and no-shows
- Daily capacity summary for owners

## Permissions & privacy

- Guest data (name/phone) optional and configurable
- All guest info stored only for duration of booking
- Owner has sole admin access via authenticated Telegram account

## Edge cases

- No available slots for requested date/time
- Guest attempts to book within minimum lead time
- Multiple users trying to book same slot simultaneously
- Invalid date/time selections
- Owner changes configuration during active booking

## Required tests

- End-to-end booking flow with availability checks
- Admin configuration changes propagate correctly
- Reminder scheduling at configured intervals
- No-show marking updates booking status
- Edge case: simultaneous booking attempts

## Assumptions

- Single owner account by default
- Timezone set at venue configuration
- Table assignment algorithm prevents overlaps
- Guest info requirements can be configured per owner
