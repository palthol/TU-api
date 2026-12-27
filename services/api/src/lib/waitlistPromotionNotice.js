import { postDiscordWebhook } from '../services/discord.js';

const NY_TZ = 'America/New_York';

/**
 * First token of a display name. Drops `[tag]` prefixes so test seeds and
 * nicknames do not leak a last name. Never returns a second token.
 * @param {unknown} fullName
 */
export function firstNameFromFullName(fullName) {
  if (typeof fullName !== 'string') return 'Member';
  const parts = fullName
    .trim()
    .split(/\s+/)
    .filter((part) => part && !part.startsWith('['));
  return parts[0] || 'Member';
}

/**
 * Gym-local session when, e.g. `Tue, Jun 1, 7:00 PM`.
 * @param {unknown} iso
 */
export function formatGymSessionWhen(iso) {
  const date = iso instanceof Date ? iso : new Date(String(iso ?? ''));
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: NY_TZ,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/**
 * @param {{ firstName: string, className: string, whenLabel: string }} parts
 */
export function buildWaitlistPromotionContent({ firstName, className, whenLabel }) {
  return `Waitlist: ${firstName} promoted into ${className} · ${whenLabel}`;
}

async function loadPromotionContext(supabase, promoted) {
  const participantId = promoted?.participant_id;
  const sessionId = promoted?.session_id;
  if (!participantId || !sessionId) return null;

  const { data: person, error: personErr } = await supabase
    .from('participants')
    .select('id, full_name')
    .eq('id', participantId)
    .maybeSingle();
  if (personErr || !person) return null;

  const { data: session, error: sessionErr } = await supabase
    .from('sessions')
    .select('id, starts_at, session_label, class_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (sessionErr || !session) return null;

  let className = typeof session.session_label === 'string' ? session.session_label.trim() : '';
  if (session.class_id) {
    const { data: klass, error: classErr } = await supabase
      .from('classes')
      .select('id, name')
      .eq('id', session.class_id)
      .maybeSingle();
    if (!classErr && typeof klass?.name === 'string' && klass.name.trim()) {
      className = klass.name.trim();
    }
  }
  if (!className) className = 'class';

  const whenLabel = formatGymSessionWhen(session.starts_at);
  if (!whenLabel) return null;

  return {
    firstName: firstNameFromFullName(person.full_name),
    className,
    whenLabel,
  };
}

/**
 * Fail-soft Discord notice when a waitlisted row is auto-promoted.
 * Never throws. Reuses DISCORD_WEBHOOK_URL / postDiscordWebhook from the daily digest.
 * @param {{ supabase?: object | null, promoted?: object | null, postWebhook?: typeof postDiscordWebhook }} args
 */
export async function notifyWaitlistPromotion({
  supabase,
  promoted,
  postWebhook = postDiscordWebhook,
} = {}) {
  try {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
    if (!webhookUrl || typeof webhookUrl !== 'string' || !supabase || !promoted?.id) {
      return { posted: false, skipped: true };
    }
    const parts = await loadPromotionContext(supabase, promoted);
    if (!parts) return { posted: false, skipped: true };
    const content = buildWaitlistPromotionContent(parts);
    await postWebhook(webhookUrl, content);
    return { posted: true, content };
  } catch (error) {
    console.error('waitlist.promotion.discord.failed', {
      message: error instanceof Error ? error.message : String(error),
    });
    return { posted: false, error: true };
  }
}
