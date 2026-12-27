import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildWaitlistPromotionContent,
  firstNameFromFullName,
  formatGymSessionWhen,
  notifyWaitlistPromotion,
} from './waitlistPromotionNotice.js';

describe('waitlist promotion Discord notice', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses only the first name and drops bracket tags', () => {
    expect(firstNameFromFullName('Alexandra Rivera')).toBe('Alexandra');
    expect(firstNameFromFullName('[TU-TEST] Pat Three')).toBe('Pat');
    expect(firstNameFromFullName('  ')).toBe('Member');
    expect(firstNameFromFullName(null)).toBe('Member');
  });

  it('formats the gym-local session time', () => {
    expect(formatGymSessionWhen('2027-06-01T23:00:00.000Z')).toBe('Tue, Jun 1, 7:00 PM');
  });

  it('builds a short notice without a last name', () => {
    const content = buildWaitlistPromotionContent({
      firstName: 'Pat',
      className: 'Class 1',
      whenLabel: 'Tue, Jun 1, 7:00 PM',
    });
    expect(content).toBe('Waitlist: Pat promoted into Class 1 · Tue, Jun 1, 7:00 PM');
    expect(content).not.toMatch(/Rivera|Three/i);
  });

  it('posts to the digest webhook and swallows webhook errors', async () => {
    vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://example.invalid/test-only');
    const supabase = {
      from(table) {
        const row =
          table === 'participants'
            ? { id: 'p1', full_name: 'Alexandra Rivera' }
            : table === 'sessions'
              ? {
                  id: 's1',
                  starts_at: '2027-06-01T23:00:00.000Z',
                  session_label: 'Class 1',
                  class_id: 'c1',
                }
              : { id: 'c1', name: 'Intro 1' };
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle: async () => ({ data: row, error: null }),
        };
      },
    };

    const postWebhook = vi.fn(async () => {});
    const posted = await notifyWaitlistPromotion({
      supabase,
      promoted: { id: 'b1', participant_id: 'p1', session_id: 's1' },
      postWebhook,
    });
    expect(posted.posted).toBe(true);
    expect(postWebhook).toHaveBeenCalledTimes(1);
    expect(postWebhook.mock.calls[0][0]).toBe('https://example.invalid/test-only');
    expect(postWebhook.mock.calls[0][1]).toBe('Waitlist: Alexandra promoted into Intro 1 · Tue, Jun 1, 7:00 PM');
    expect(postWebhook.mock.calls[0][1]).not.toContain('Rivera');

    const failing = vi.fn(async () => {
      throw new Error('discord_http_500: boom');
    });
    const failed = await notifyWaitlistPromotion({
      supabase,
      promoted: { id: 'b1', participant_id: 'p1', session_id: 's1' },
      postWebhook: failing,
    });
    expect(failed).toEqual({ posted: false, error: true });
  });

  it('skips when the webhook is not configured', async () => {
    delete process.env.DISCORD_WEBHOOK_URL;
    const postWebhook = vi.fn(async () => {});
    const result = await notifyWaitlistPromotion({
      supabase: {},
      promoted: { id: 'b1' },
      postWebhook,
    });
    expect(result.skipped).toBe(true);
    expect(postWebhook).not.toHaveBeenCalled();
  });
});
