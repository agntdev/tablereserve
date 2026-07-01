import { buildBot } from "./bot.js";
import { setDefaultCommands } from "./toolkit/index.js";
import { startReminderPoller } from "./reminder.js";
import { sendDailySummary } from "./notifications.js";
import { getStore } from "./storage.js";
import { addDays, now } from "./clock.js";

async function main() {
  const token = process.env.BOT_TOKEN;
  if (!token) {
    console.error("BOT_TOKEN is required");
    process.exit(1);
  }
  const bot = await buildBot(token);
  // Publish the "/" command list to Telegram (discoverability). A button-first
  // bot exposes only /start + /help; everything else is reached via menu buttons.
  await setDefaultCommands(bot);
  // Start the reminder poller (checks every 60s for due reminders)
  startReminderPoller(bot);
  // Schedule daily summary at a fixed time each day (approximate: check every hour
  // and send if the hour matches a configurable target, default 09:00 venue-time).
  scheduleDailySummary(bot.api.sendMessage.bind(bot.api));
  bot.start();
}

/**
 * Schedule a periodic check that sends the daily summary once per day
 * around the venue's configured morning time.
 */
function scheduleDailySummary(sendMessage: (chatId: number | string, text: string, opts?: any) => Promise<any>): void {
  const CHECK_INTERVAL_MS = 60 * 60 * 1000; // every hour
  let lastSentDate = "";

  setInterval(async () => {
    try {
      const store = getStore();
      const config = await store.getVenueConfig();
      const today = now();
      const todayStr = today.toISOString().slice(0, 10);
      if (todayStr === lastSentDate) return; // already sent today

      // Check if current hour matches 09:00 in venue timezone (approximate)
      const hour = parseInt(
        new Intl.DateTimeFormat("en-US", {
          hour: "numeric",
          hour12: false,
          timeZone: config.timezone,
        }).format(today),
        10,
      );
      if (hour === 9) {
        await sendDailySummary(sendMessage);
        lastSentDate = todayStr;
      }
    } catch (err) {
      console.error("[daily-summary] scheduler error:", err);
    }
  }, CHECK_INTERVAL_MS);
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
