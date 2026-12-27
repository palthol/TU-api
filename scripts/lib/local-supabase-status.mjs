/**
 * Parse `supabase status` machine output. Never log key values.
 *
 * CLI 2.105 omits SERVICE_ROLE_KEY / ANON_KEY / JWT_SECRET from JSON when
 * gotrue is excluded (`supabase start -x gotrue`). API_URL can still be
 * present (kong + postgrest). The smoke job must not exclude gotrue.
 */

export function parseStatusJson(raw) {
  const text = String(raw || '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('supabase status did not return JSON');
  }
  return JSON.parse(text.slice(start, end + 1));
}

export function parseStatusEnv(raw) {
  const out = {};
  for (const line of String(raw || '').split('\n')) {
    const m = line.match(/^(API_URL|SERVICE_ROLE_KEY|ANON_KEY)=(.*)$/);
    if (!m) continue;
    let value = m[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

/**
 * @param {object | null | undefined} status
 * @returns {{ apiUrl: string, serviceRoleKey: string }}
 */
export function credentialsFromStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    return { apiUrl: '', serviceRoleKey: '' };
  }
  const apiUrl = String(status.API_URL || status.apiUrl || '').replace(/\/$/, '');
  const serviceRoleKey = String(
    status.SERVICE_ROLE_KEY || status.service_role_key || '',
  ).trim();
  return { apiUrl, serviceRoleKey };
}
