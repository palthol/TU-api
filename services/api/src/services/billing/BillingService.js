export class BillingService {
  constructor(supabase) {
    this.supabase = supabase;
  }

  async generateDueCharges() {
    const { data, error } = await this.supabase.rpc('generate_monthly_charges');
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  }

  async generateSubscriptionCharges({ dryRun = false } = {}) {
    const { data, error } = await this.supabase.rpc('generate_subscription_charges', {
      p_dry_run: Boolean(dryRun),
    });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  }

  async resolveInitialChargePreference(planDefinitionId, requestedPreference) {
    if (typeof requestedPreference === 'boolean') return requestedPreference;

    const { data, error } = await this.supabase
      .from('plan_definitions')
      .select('billing_cadence, price_cents')
      .eq('id', planDefinitionId)
      .maybeSingle();

    if (error) throw error;
    return data?.billing_cadence === 'monthly' && Number(data.price_cents) > 0;
  }

  /**
   * Staff plan change with no charge and no proration.
   * Does not consult resolveInitialChargePreference — a charge is never allowed.
   */
  async changeSubscriptionPlanNoCharge({
    subscriptionId = null,
    participantId = null,
    planDefinitionId,
    effectiveDate = null,
    notes = null,
    createdBy = null,
  }) {
    const { data, error } = await this.supabase.rpc('change_subscription_plan_no_charge', {
      p_subscription_id: subscriptionId,
      p_participant_id: participantId,
      p_new_plan_definition_id: planDefinitionId,
      p_effective_date: effectiveDate,
      p_notes: notes,
      p_created_by: createdBy,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    return row && typeof row === 'object' ? row : {};
  }
}
