import { describe, expect, it, vi } from 'vitest';
import {
  enrollSubscription,
  parseEnrollmentBillingDay,
  parseEnrollmentInitialPayment,
  parseEnrollmentNextChargeDate,
} from './enrollSubscription.js';

const PARTICIPANT_ID = '22222222-2222-4222-8222-222222222222';
const PLAN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('parseEnrollmentInitialPayment', () => {
  it('omits when neither initial_payment nor prepaid is sent', () => {
    expect(parseEnrollmentInitialPayment({ participant_id: PARTICIPANT_ID })).toEqual({ omitted: true });
    expect(parseEnrollmentInitialPayment({ initial_payment: null })).toEqual({ omitted: true });
  });

  it('accepts record-payment field names on prepaid alias', () => {
    expect(
      parseEnrollmentInitialPayment({
        prepaid: {
          amount_cents: 15000,
          method: 'cashapp',
          paid_at: '2026-12-11',
          reference: 'cashapp_synthetic',
          notes: 'front desk',
        },
      }),
    ).toEqual({
      ok: true,
      value: {
        amount_cents: 15000,
        method: 'cashapp',
        paid_at: '2026-12-11T00:00:00.000Z',
        reference: 'cashapp_synthetic',
        notes: 'front desk',
        issued_by: null,
        issue_receipt: true,
        idempotency_key: null,
      },
    });
  });

  it('rejects zero, negative, and non-integer amounts', () => {
    expect(
      parseEnrollmentInitialPayment({ initial_payment: { amount_cents: 0, method: 'card' } }),
    ).toEqual({ error: 'invalid_amount_cents' });
    expect(
      parseEnrollmentInitialPayment({ initial_payment: { amount_cents: -1, method: 'card' } }),
    ).toEqual({ error: 'invalid_amount_cents' });
    expect(
      parseEnrollmentInitialPayment({ initial_payment: { amount_cents: 10.5, method: 'card' } }),
    ).toEqual({ error: 'invalid_amount_cents' });
  });
});

describe('parseEnrollmentNextChargeDate', () => {
  it('accepts ISO dates and rejects invalid calendars', () => {
    expect(parseEnrollmentNextChargeDate('2026-02-10')).toEqual({ ok: true, value: '2026-02-10' });
    expect(parseEnrollmentNextChargeDate('2026-02-30')).toEqual({ error: 'invalid_next_charge_date' });
    expect(parseEnrollmentNextChargeDate('02/10/2026')).toEqual({ error: 'invalid_next_charge_date' });
  });
});

describe('parseEnrollmentBillingDay', () => {
  it('accepts 1..31 and rejects 0, 32, and non-integers', () => {
    expect(parseEnrollmentBillingDay(1)).toEqual({ ok: true, value: 1 });
    expect(parseEnrollmentBillingDay(16)).toEqual({ ok: true, value: 16 });
    expect(parseEnrollmentBillingDay(31)).toEqual({ ok: true, value: 31 });
    expect(parseEnrollmentBillingDay(undefined)).toEqual({ omitted: true });
    expect(parseEnrollmentBillingDay(null)).toEqual({ omitted: true });
    expect(parseEnrollmentBillingDay(0)).toEqual({ error: 'invalid_billing_day' });
    expect(parseEnrollmentBillingDay(32)).toEqual({ error: 'invalid_billing_day' });
    expect(parseEnrollmentBillingDay(16.5)).toEqual({ error: 'invalid_billing_day' });
    expect(parseEnrollmentBillingDay('16')).toEqual({ error: 'invalid_billing_day' });
  });
});

describe('enrollSubscription', () => {
  it('keeps the create_subscription RPC when prepaid fields are omitted', async () => {
    const supabase = {
      from: vi.fn(() => {
        throw new Error('explicit create_initial_charge must not read the plan catalog');
      }),
      rpc: vi.fn(async () => ({
        data: { subscription_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
        error: null,
      })),
    };

    const result = await enrollSubscription(supabase, {
      participant_id: PARTICIPANT_ID,
      plan_definition_id: PLAN_ID,
      account_id: ACCOUNT_ID,
      create_initial_charge: false,
    });

    expect(result.error).toBeNull();
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription',
      expect.objectContaining({ p_create_initial_charge: false }),
    );
    expect(JSON.stringify(supabase.rpc.mock.calls)).not.toContain('create_subscription_with_initial_payment');
  });

  it('uses the prepaid helper when only billing_day is set', async () => {
    const supabase = {
      from: vi.fn(() => {
        throw new Error('explicit create_initial_charge must not read the plan catalog');
      }),
      rpc: vi.fn(async () => ({
        data: { subscription_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', billing_day: 29 },
        error: null,
      })),
    };

    const result = await enrollSubscription(supabase, {
      participant_id: PARTICIPANT_ID,
      plan_definition_id: PLAN_ID,
      account_id: ACCOUNT_ID,
      create_initial_charge: false,
      billing_day: 29,
    });

    expect(result.error).toBeNull();
    expect(supabase.rpc).toHaveBeenCalledWith(
      'create_subscription_with_initial_payment',
      expect.objectContaining({ p_billing_day: 29, p_next_charge_date: null }),
    );
  });
});
