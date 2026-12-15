import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAutochargeDiscordContent,
  formatUsdFromCents,
  isSubscriptionAutochargeEnabled,
  notifySubscriptionAutocharge,
  sumChargeCents,
} from './subscriptionAutocharge.js';

describe('isSubscriptionAutochargeEnabled', () => {
  it('is off by default and for non-true values', () => {
    expect(isSubscriptionAutochargeEnabled({})).toBe(false);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: '' })).toBe(false);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: 'false' })).toBe(false);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: '0' })).toBe(false);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: 'maybe' })).toBe(false);
  });

  it('accepts 1/true/yes/on case-insensitively', () => {
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: 'true' })).toBe(true);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: 'TRUE' })).toBe(true);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: '1' })).toBe(true);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: 'yes' })).toBe(true);
    expect(isSubscriptionAutochargeEnabled({ SUBSCRIPTION_AUTOCHARGE_ENABLED: ' on ' })).toBe(true);
  });
});

describe('money helpers', () => {
  it('sums amount_cents and formats USD without names', () => {
    expect(sumChargeCents([{ amount_cents: 10000 }, { amount_cents: 250 }])).toBe(10250);
    expect(sumChargeCents(null)).toBe(0);
    expect(formatUsdFromCents(10250)).toBe('$102.50');
    expect(formatUsdFromCents(0)).toBe('$0.00');
    expect(formatUsdFromCents(-50)).toBe('-$0.50');
  });

  it('builds a count-and-total Discord line with no last names', () => {
    const apply = buildAutochargeDiscordContent({ count: 2, totalCents: 15000 });
    const dry = buildAutochargeDiscordContent({ dryRun: true, count: 2, totalCents: 15000 });
    expect(apply).toBe('Subscription autocharge: created 2 charges totaling $150.00.');
    expect(dry).toBe('Subscription autocharge dry-run: would create 2 charges totaling $150.00.');
    expect(apply).not.toContain('Smith');
    expect(dry).not.toContain('Smith');
  });
});

describe('notifySubscriptionAutocharge', () => {
  afterEach(() => {
    delete process.env.DISCORD_WEBHOOK_URL;
  });

  it('skips when the webhook is unset', async () => {
    delete process.env.DISCORD_WEBHOOK_URL;
    const postWebhook = vi.fn();
    const result = await notifySubscriptionAutocharge({
      charges: [{ amount_cents: 100 }],
      postWebhook,
    });
    expect(result).toEqual({ posted: false, skipped: true });
    expect(postWebhook).not.toHaveBeenCalled();
  });

  it('fail-softs webhook errors', async () => {
    process.env.DISCORD_WEBHOOK_URL = 'https://example.invalid/test-only';
    const postWebhook = vi.fn(async () => {
      throw new Error('discord_http_500: boom');
    });
    const result = await notifySubscriptionAutocharge({
      charges: [{ amount_cents: 5000, last_name: 'ShouldNotLeak' }],
      postWebhook,
    });
    expect(result).toEqual({ posted: false, error: true });
    expect(postWebhook.mock.calls[0][1]).not.toContain('ShouldNotLeak');
  });
});
