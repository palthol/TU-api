const DEFAULT_API_BASE_URL = 'https://api.templeunderground.com';
const AUTOCHARGE_PATH = '/api/admin/billing/autocharge-subscriptions';

function requiredEnv(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`missing_required_binding:${name}`);
  }
  return value.trim();
}

async function runSubscriptionAutocharge(env, source, scheduledTime) {
  const apiBaseUrl = (env.API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/$/, '');
  const cronSecret = requiredEnv(env.CRON_SECRET, 'CRON_SECRET');
  const response = await fetch(`${apiBaseUrl}${AUTOCHARGE_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-cron-secret': cronSecret,
      'user-agent': 'temple-underground-subscription-autocharge/1.0',
    },
    body: '{}',
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`subscription_autocharge_failed: status=${response.status} body=${body.slice(0, 500)}`);
  }

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error('subscription_autocharge_invalid_json_response');
  }

  if (payload?.ok !== true) {
    throw new Error(`subscription_autocharge_unsuccessful: ${body.slice(0, 500)}`);
  }

  console.log(JSON.stringify({
    event: payload.disabled === true
      ? 'subscription_autocharge_disabled'
      : 'subscription_autocharge_succeeded',
    source,
    scheduled_time: scheduledTime,
    disabled: payload.disabled === true,
    dry_run: payload.dry_run ?? false,
    created: payload.created ?? null,
    would_create: payload.would_create ?? null,
    total_cents: payload.total_cents ?? null,
  }));
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(
      runSubscriptionAutocharge(env, 'scheduled', new Date(controller.scheduledTime).toISOString()),
    );
  },

  async fetch() {
    // Schedule-only. A public HTTP request must not create charges.
    return new Response('Not found', { status: 404 });
  },
};
