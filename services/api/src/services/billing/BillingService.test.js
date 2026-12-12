import { describe, expect, it, vi } from 'vitest';
import { BillingService } from './BillingService.js';

const PLAN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUBSCRIPTION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PERSON_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ACCOUNT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const NEW_PLAN_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

describe('BillingService.resolveInitialChargePreference', () => {
  it('returns an explicit boolean without reading the plan catalog', async () => {
    const supabase = { from: vi.fn(), rpc: vi.fn() };
    const service = new BillingService(supabase);
    await expect(service.resolveInitialChargePreference(PLAN_ID, false)).resolves.toBe(false);
    await expect(service.resolveInitialChargePreference(PLAN_ID, true)).resolves.toBe(true);
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('defaults paid monthly plans to an initial charge', async () => {
    const supabase = {
      from: vi.fn(() => {
        const q = {
          select: vi.fn(() => q),
          eq: vi.fn(() => q),
          maybeSingle: vi.fn(async () => ({
            data: { billing_cadence: 'monthly', price_cents: 15000 },
            error: null,
          })),
        };
        return q;
      }),
    };
    const service = new BillingService(supabase);
    await expect(service.resolveInitialChargePreference(PLAN_ID)).resolves.toBe(true);
  });
});

describe('BillingService.changeSubscriptionPlanNoCharge', () => {
  it('calls the no-charge RPC and never consults initial-charge preference', async () => {
    const from = vi.fn(() => {
      throw new Error('plan change must not query tables');
    });
    const rpc = vi.fn(async () => ({
      data: {
        old_subscription_id: SUBSCRIPTION_ID,
        new_subscription_id: SUBSCRIPTION_ID,
        account_id: ACCOUNT_ID,
        participant_id: PERSON_ID,
        plan_definition_id: NEW_PLAN_ID,
        current_plan_definition_id: PLAN_ID,
        pending_plan_definition_id: NEW_PLAN_ID,
        effective_date: '2026-12-01',
        takes_effect_on: '2027-01-01',
        next_charge_date: '2027-01-01',
        initial_charge_id: null,
        automatic_billing_starts_at: '2027-01-01',
      },
      error: null,
    }));
    const service = new BillingService({ from, rpc });

    const result = await service.changeSubscriptionPlanNoCharge({
      participantId: PERSON_ID,
      planDefinitionId: NEW_PLAN_ID,
      effectiveDate: '2026-12-01',
      notes: 'correction',
      createdBy: 'staff:front_desk',
    });

    expect(rpc).toHaveBeenCalledWith('change_subscription_plan_no_charge', {
      p_subscription_id: null,
      p_participant_id: PERSON_ID,
      p_new_plan_definition_id: NEW_PLAN_ID,
      p_effective_date: '2026-12-01',
      p_notes: 'correction',
      p_created_by: 'staff:front_desk',
    });
    expect(from).not.toHaveBeenCalled();
    expect(result.initial_charge_id).toBeNull();
    expect(result.new_subscription_id).toBe(SUBSCRIPTION_ID);
    expect(result.takes_effect_on).toBe('2027-01-01');
  });

  it('passes dry_run through to generate_subscription_charges', async () => {
    const rpc = vi.fn(async () => ({
      data: [{ charge_id: null, amount_cents: 10000, dry_run: true }],
      error: null,
    }));
    const service = new BillingService({ from: vi.fn(), rpc });
    const rows = await service.generateSubscriptionCharges({ dryRun: true });
    expect(rpc).toHaveBeenCalledWith('generate_subscription_charges', { p_dry_run: true });
    expect(rows).toHaveLength(1);
    expect(rows[0].dry_run).toBe(true);
  });

  it('does not call generate_monthly_charges or upgrade_subscription_prorated', async () => {
    const rpc = vi.fn(async () => ({
      data: { initial_charge_id: null, new_subscription_id: SUBSCRIPTION_ID },
      error: null,
    }));
    const service = new BillingService({ from: vi.fn(), rpc });
    await service.changeSubscriptionPlanNoCharge({
      subscriptionId: SUBSCRIPTION_ID,
      planDefinitionId: NEW_PLAN_ID,
    });
    expect(rpc.mock.calls.map((call) => call[0])).toEqual(['change_subscription_plan_no_charge']);
  });
});
