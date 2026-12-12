import { describe, it, expect, vi } from 'vitest';
import {
  attachPlanNames,
  buildDailyDigest,
  buildReminderLines,
  formatChargeLabel,
  formatDigestHeaderDate,
  isMonthlySubscriptionCharge,
} from './digestFormat.js';

const SYNTHETIC_PAYER = 'Synthetic Payer';
const SYNTHETIC_PLAN = 'Synthetic Unlimited Plan';
const CHARGE_MONTHLY = '11111111-1111-4111-8111-111111111111';
const CHARGE_ONE_OFF = '22222222-2222-4222-8222-222222222222';
const CHARGE_LABELED = '33333333-3333-4333-8333-333333333333';
const SUB_ID = '44444444-4444-4444-8444-444444444444';

describe('formatChargeLabel', () => {
  it('uses an explicit obligation label when present', () => {
    expect(
      formatChargeLabel({
        obligation_label: 'Household training',
        charge_kind: 'monthly_period',
        plan_name: SYNTHETIC_PLAN,
      }),
    ).toBe('Household training');
  });

  it('uses the plan name for monthly_period charges without an obligation label', () => {
    expect(
      formatChargeLabel({
        charge_kind: 'monthly_period',
        plan_name: SYNTHETIC_PLAN,
        obligation_label: null,
      }),
    ).toBe(SYNTHETIC_PLAN);
  });

  it('uses Monthly charge for monthly_period rows with no plan name', () => {
    expect(formatChargeLabel({ charge_kind: 'monthly_period' })).toBe('Monthly charge');
    expect(formatChargeLabel({ charge_kind: 'monthly_period', obligation_label: '  ' })).toBe(
      'Monthly charge',
    );
  });

  it('treats subscription-linked charges as monthly even without charge_kind', () => {
    expect(formatChargeLabel({ subscription_id: SUB_ID })).toBe('Monthly charge');
    expect(formatChargeLabel({ subscription_id: SUB_ID, plan_name: SYNTHETIC_PLAN })).toBe(
      SYNTHETIC_PLAN,
    );
  });

  it('treats plan-linked charges as monthly', () => {
    expect(formatChargeLabel({ plan_definition_id: 'plan-synth-1' })).toBe('Monthly charge');
    expect(formatChargeLabel({ plan_id: 'plan-synth-2', plan_name: SYNTHETIC_PLAN })).toBe(
      SYNTHETIC_PLAN,
    );
  });

  it('never labels a monthly/subscription charge as One-off charge', () => {
    const monthlyRows = [
      { charge_kind: 'monthly_period' },
      { charge_kind: 'monthly_period', plan_name: SYNTHETIC_PLAN },
      { subscription_id: SUB_ID },
      { plan_definition_id: 'plan-synth-3' },
    ];
    for (const row of monthlyRows) {
      expect(formatChargeLabel(row)).not.toBe('One-off charge');
      expect(isMonthlySubscriptionCharge(row)).toBe(true);
    }
  });

  it('keeps One-off charge for genuine one-off rows with no label', () => {
    expect(formatChargeLabel({ charge_kind: 'manual' })).toBe('One-off charge');
    expect(formatChargeLabel({ charge_kind: 'one_off' })).toBe('One-off charge');
    expect(formatChargeLabel({})).toBe('One-off charge');
  });

  it('uses an explicit description on a true one-off charge', () => {
    expect(
      formatChargeLabel({
        charge_kind: 'manual',
        description: 'Drop-in class owed',
      }),
    ).toBe('Drop-in class owed');
  });
});

describe('buildReminderLines', () => {
  it('renders monthly charges with plan name and one-off charges cleanly', () => {
    const text = buildReminderLines([
      {
        reminder_bucket: 'overdue',
        payer_name: SYNTHETIC_PAYER,
        charge_id: CHARGE_MONTHLY,
        charge_kind: 'monthly_period',
        plan_name: SYNTHETIC_PLAN,
        outstanding_cents: 12000,
        due_at: '2026-12-01',
        days_late: 10,
      },
      {
        reminder_bucket: 'due_soon',
        payer_name: SYNTHETIC_PAYER,
        charge_id: CHARGE_ONE_OFF,
        charge_kind: 'manual',
        outstanding_cents: 2500,
        due_at: '2026-12-12',
      },
      {
        reminder_bucket: 'due_soon',
        payer_name: SYNTHETIC_PAYER,
        charge_id: CHARGE_LABELED,
        charge_kind: 'monthly_period',
        outstanding_cents: 8000,
        due_at: '2026-12-13',
      },
    ]);
    expect(text).toContain(`${SYNTHETIC_PLAN} [${CHARGE_MONTHLY}] — $120.00`);
    expect(text).toContain(`One-off charge [${CHARGE_ONE_OFF}] — $25.00`);
    expect(text).toContain(`Monthly charge [${CHARGE_LABELED}] — $80.00`);
    expect(text).not.toMatch(/One-off charge \[\s*11111111/);
  });
});

describe('formatDigestHeaderDate / buildDailyDigest', () => {
  it('formats the header date in America/New_York across a UTC midnight boundary', () => {
    const instant = new Date('2026-12-12T01:00:00.000Z');
    expect(formatDigestHeaderDate(instant)).toBe('2026-12-11');
    const digest = buildDailyDigest({ now: instant, rows: [], leads24h: 0 });
    expect(digest.today).toBe('2026-12-11');
    expect(digest.content).toContain('**Temple Underground — daily digest (2026-12-11)**');
    expect(digest.content).not.toContain('daily digest (2026-12-12)');
  });

  it('keeps the same Eastern calendar date later the same gym day', () => {
    expect(formatDigestHeaderDate(new Date('2026-12-12T13:00:00.000Z'))).toBe('2026-12-12');
  });
});

describe('attachPlanNames', () => {
  it('copies plan names from subscriptions onto synthetic reminder rows', async () => {
    const select = vi.fn(() => ({
      in: vi.fn(async () => ({
        data: [{ id: SUB_ID, plan_definitions: { name: SYNTHETIC_PLAN } }],
        error: null,
      })),
    }));
    const supabase = {
      from: vi.fn(() => ({ select })),
    };
    const rows = [
      {
        charge_id: CHARGE_MONTHLY,
        subscription_id: SUB_ID,
        charge_kind: 'monthly_period',
      },
    ];
    const enriched = await attachPlanNames(supabase, rows);
    expect(enriched[0].plan_name).toBe(SYNTHETIC_PLAN);
    expect(formatChargeLabel(enriched[0])).toBe(SYNTHETIC_PLAN);
    expect(supabase.from).toHaveBeenCalledWith('subscriptions');
    expect(select).toHaveBeenCalledWith(
      expect.stringContaining('plan_definitions!subscriptions_plan_definition_id_fkey('),
    );
    expect(select.mock.calls[0][0]).not.toMatch(/plan_definitions\(/);
  });

  it('leaves rows unchanged when the lookup fails', async () => {
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          in: vi.fn(async () => ({ data: null, error: { message: 'synthetic lookup failed' } })),
        })),
      })),
    };
    const rows = [{ charge_id: CHARGE_MONTHLY, subscription_id: SUB_ID, charge_kind: 'monthly_period' }];
    const enriched = await attachPlanNames(supabase, rows);
    expect(enriched).toEqual(rows);
    expect(formatChargeLabel(enriched[0])).toBe('Monthly charge');
  });
});
