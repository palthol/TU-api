import { postDiscordWebhook } from '../services/discord.js';

const ENABLED_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * Scheduler kill switch. Unset / empty / anything other than 1|true|yes|on
 * (case-insensitive) means the dedicated autocharge route must no-op.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function isSubscriptionAutochargeEnabled(env = process.env) {
  const raw = env.SUBSCRIPTION_AUTOCHARGE_ENABLED;
  if (typeof raw !== 'string') return false;
  return ENABLED_VALUES.has(raw.trim().toLowerCase());
}

/**
 * @param {unknown} charges
 * @returns {number}
 */
export function sumChargeCents(charges) {
  return (Array.isArray(charges) ? charges : []).reduce((sum, row) => {
    const n = Number(row?.amount_cents);
    return sum + (Number.isFinite(n) ? Math.trunc(n) : 0);
  }, 0);
}

/**
 * Integer cents → `$12.34`. No member names.
 * @param {unknown} cents
 */
export function formatUsdFromCents(cents) {
  const n = Number.isFinite(Number(cents)) ? Math.trunc(Number(cents)) : 0;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}$${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Staff Discord line: count + total only. Never include names or ids.
 * @param {{ dryRun?: boolean, count?: number, totalCents?: number }} args
 */
export function buildAutochargeDiscordContent({ dryRun = false, count = 0, totalCents = 0 } = {}) {
  const total = formatUsdFromCents(totalCents);
  if (dryRun) {
    return `Subscription autocharge dry-run: would create ${count} charges totaling ${total}.`;
  }
  return `Subscription autocharge: created ${count} charges totaling ${total}.`;
}

/**
 * Fail-soft Discord summary after a generator run. Never throws.
 * Skips when DISCORD_WEBHOOK_URL is unset.
 * @param {{ dryRun?: boolean, charges?: unknown, postWebhook?: typeof postDiscordWebhook }} args
 */
export async function notifySubscriptionAutocharge({
  dryRun = false,
  charges = [],
  postWebhook = postDiscordWebhook,
} = {}) {
  try {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl || typeof webhookUrl !== 'string') {
      return { posted: false, skipped: true };
    }
    const list = Array.isArray(charges) ? charges : [];
    const content = buildAutochargeDiscordContent({
      dryRun: Boolean(dryRun),
      count: list.length,
      totalCents: sumChargeCents(list),
    });
    await postWebhook(webhookUrl, content);
    return { posted: true, content };
  } catch (error) {
    console.error('billing.autocharge.discord.failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { posted: false, error: true };
  }
}
