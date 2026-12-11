import { sendDatabaseError } from '../../lib/exposeSupabaseError.js';
import {
  REMINDER_SELECT,
  attachPlanNames,
  buildDailyDigest,
  buildReminderLines,
} from '../../lib/digestFormat.js';
import { postDiscordWebhook } from '../../services/discord.js';

/**
 * Admin-triggered notifications (e.g. Discord webhooks for billing reminders).
 * @param {import('express').Router} router
 * @param {{ supabase: import('@supabase/supabase-js').SupabaseClient | null }} ctx
 */
export function registerAdminNotificationRoutes(router, { supabase }) {
  router.post('/notifications/discord/payment-reminders', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
      if (!webhookUrl) return res.status(500).json({ ok: false, error: 'discord_webhook_not_configured' });

      const { data, error } = await supabase
        .from('view_payer_payment_reminders')
        .select(REMINDER_SELECT)
        .order('due_at', { ascending: true });
      if (error) return sendDatabaseError(res, error, { context: 'notifications.payment_reminders' });

      const rows = await attachPlanNames(supabase, data ?? []);
      const header = '**Payment reminders** (overdue + due in 3 days)\n';
      const body = buildReminderLines(rows);
      const content = `${header}\n${body}`;
      await postDiscordWebhook(webhookUrl, content);
      return res.json({ ok: true, posted: true, rowCount: rows.length });
    } catch (e) {
      console.error(e);
      const msg = e instanceof Error ? e.message : 'server_error';
      if (String(msg).startsWith('discord_')) {
        return res.status(502).json({ ok: false, error: msg });
      }
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });

  router.post('/notifications/discord/daily-digest', async (req, res) => {
    try {
      if (!supabase) return res.status(500).json({ ok: false, error: 'supabase_not_configured' });
      const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
      if (!webhookUrl) return res.status(500).json({ ok: false, error: 'discord_webhook_not_configured' });

      const { data: reminderRows, error: remErr } = await supabase
        .from('view_payer_payment_reminders')
        .select(REMINDER_SELECT)
        .order('due_at', { ascending: true });
      if (remErr) return sendDatabaseError(res, remErr, { context: 'notifications.daily_digest' });

      const rows = await attachPlanNames(supabase, reminderRows ?? []);

      let leads24h = 0;
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const { count, error: leadErr } = await supabase
        .from('marketing_leads')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', since);
      if (!leadErr && typeof count === 'number') leads24h = count;

      const digest = buildDailyDigest({ now: new Date(), rows, leads24h });

      await postDiscordWebhook(webhookUrl, digest.content);
      return res.json({
        ok: true,
        posted: true,
        summary: {
          date: digest.today,
          reminderTotal: digest.reminderTotal,
          overdueCount: digest.overdueCount,
          dueSoonCount: digest.dueSoonCount,
          marketingLeads24h: digest.marketingLeads24h,
        },
      });
    } catch (e) {
      console.error(e);
      const msg = e instanceof Error ? e.message : 'server_error';
      if (String(msg).startsWith('discord_')) {
        return res.status(502).json({ ok: false, error: msg });
      }
      return res.status(500).json({ ok: false, error: 'server_error' });
    }
  });
}
