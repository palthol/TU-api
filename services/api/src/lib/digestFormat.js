import { nyCalendarDate } from './gymTime.js';

const ONE_OFF_LABEL = 'One-off charge';
const MONTHLY_LABEL = 'Monthly charge';

const REMINDER_SELECT =
  'charge_id, payer_name, obligation_label, billing_obligation_id, due_at, days_late, reminder_bucket, outstanding_cents, charge_kind, subscription_id';

function trimText(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const trimmed = trimText(value);
    if (trimmed) return trimmed;
  }
  return '';
}

function nestedPlanName(value) {
  const plan = Array.isArray(value) ? value[0] : value;
  if (!plan || typeof plan !== 'object') return '';
  return firstNonEmpty(plan.name, plan.plan_name);
}

/**
 * Monthly subscription charges are `charge_kind = monthly_period` or linked to a
 * subscription / plan even when the reporting view has no obligation label.
 */
export function isMonthlySubscriptionCharge(row) {
  const kind = trimText(row?.charge_kind).toLowerCase();
  if (kind === 'monthly_period') return true;
  if (row?.subscription_id) return true;
  if (row?.plan_definition_id || row?.plan_id) return true;
  if (firstNonEmpty(row?.plan_name) || nestedPlanName(row?.plan_definitions) || nestedPlanName(row?.plan)) {
    return true;
  }
  return false;
}

/**
 * Discord line label for an outstanding charge.
 * Explicit obligation labels (and one-off descriptions) win. Monthly /
 * subscription charges without a label use the plan name, then "Monthly charge".
 * Genuine one-off charges keep "One-off charge".
 */
export function formatChargeLabel(row) {
  const explicit = firstNonEmpty(row?.obligation_label);
  if (explicit) return explicit;

  if (isMonthlySubscriptionCharge(row)) {
    return (
      firstNonEmpty(
        row?.plan_name,
        nestedPlanName(row?.plan_definitions),
        nestedPlanName(row?.plan),
      ) || MONTHLY_LABEL
    );
  }

  return firstNonEmpty(row?.description, row?.notes) || ONE_OFF_LABEL;
}

const fmtMoney = (n) => {
  const x = Number(n);
  if (!Number.isFinite(x)) return '?';
  return x.toFixed(2);
};

export function buildReminderLines(rows) {
  const overdue = (rows || []).filter((r) => r.reminder_bucket === 'overdue');
  const dueSoon = (rows || []).filter((r) => r.reminder_bucket === 'due_soon');
  const lines = [];
  lines.push(`**Overdue (${overdue.length})**`);
  if (!overdue.length) lines.push('— none');
  else {
    for (const r of overdue) {
      lines.push(
        `• ${r.payer_name} — ${formatChargeLabel(r)} [${r.charge_id}] — $${fmtMoney(Number(r.outstanding_cents) / 100)} due ${r.due_at} (${r.days_late}d late)`,
      );
    }
  }
  lines.push('');
  lines.push(`**Due soon (${dueSoon.length})**`);
  if (!dueSoon.length) lines.push('— none');
  else {
    for (const r of dueSoon) {
      lines.push(
        `• ${r.payer_name} — ${formatChargeLabel(r)} [${r.charge_id}] — $${fmtMoney(Number(r.outstanding_cents) / 100)} due ${r.due_at}`,
      );
    }
  }
  return lines.join('\n');
}

/** Gym-local calendar date used in the daily digest header and summary.date. */
export function formatDigestHeaderDate(now = new Date()) {
  return nyCalendarDate(now);
}

export function buildDailyDigest({ now = new Date(), rows = [], leads24h = 0 } = {}) {
  const today = formatDigestHeaderDate(now);
  const list = rows || [];
  const overdue = list.filter((r) => r.reminder_bucket === 'overdue');
  const dueSoon = list.filter((r) => r.reminder_bucket === 'due_soon');
  const reminderBlock = buildReminderLines(list);
  const content = [
    `**Temple Underground — daily digest (${today})**`,
    '',
    `New marketing leads (24h): **${leads24h}**`,
    `Open payment reminders: **${list.length}** (${overdue.length} overdue, ${dueSoon.length} due soon)`,
    '',
    reminderBlock,
  ].join('\n');
  return {
    today,
    content,
    reminderTotal: list.length,
    overdueCount: overdue.length,
    dueSoonCount: dueSoon.length,
    marketingLeads24h: leads24h,
  };
}

function planNameFromSubscriptionRow(row) {
  if (!row || typeof row !== 'object') return '';
  return firstNonEmpty(
    row.plan_name,
    nestedPlanName(row.plan_definitions),
    nestedPlanName(row.plan),
  );
}

/**
 * Best-effort plan names for reminder rows that already have a subscription_id.
 * Failures leave rows unchanged so the digest still posts with "Monthly charge".
 */
export async function attachPlanNames(supabase, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!supabase) return list;
  const ids = [...new Set(list.map((row) => row?.subscription_id).filter(Boolean))];
  if (!ids.length) return list;
  try {
    const { data, error } = await supabase
      .from('subscriptions')
      .select('id, plan_definitions!subscriptions_plan_definition_id_fkey(name)')
      .in('id', ids);
    if (error || !Array.isArray(data)) return list;
    const names = new Map();
    for (const row of data) {
      const name = planNameFromSubscriptionRow(row);
      if (row?.id && name) names.set(row.id, name);
    }
    if (!names.size) return list;
    return list.map((row) => {
      if (firstNonEmpty(row?.plan_name)) return row;
      const plan_name = names.get(row?.subscription_id);
      return plan_name ? { ...row, plan_name } : row;
    });
  } catch {
    return list;
  }
}

export { REMINDER_SELECT, ONE_OFF_LABEL, MONTHLY_LABEL, fmtMoney };
