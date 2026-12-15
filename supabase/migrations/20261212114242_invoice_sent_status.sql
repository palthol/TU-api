-- Formal invoice "sent" status + sent_at timestamp.
-- In-repo only. Do NOT apply to production without explicit operator approval.
-- Timestamp sorts after 20261211184500.
--
-- Adds:
--   invoices.status may be 'sent' (issued → sent → paid | void)
--   invoices.sent_at timestamptz
--
-- Does not add sent_via / sent_note; invoices.notes already stores operator comments.
-- Existing issued / paid / void rows are unchanged (sent_at stays null).
--
-- Rollback (do not ship as a follow-up without operator approval):
--   alter table public.invoices drop constraint if exists invoices_status_check;
--   alter table public.invoices
--     add constraint invoices_status_check check (status in ('issued', 'paid', 'void'));
--   alter table public.invoices drop column if exists sent_at;
--   drop index if exists public.idx_invoices_status_issued;

alter table public.invoices
  add column if not exists sent_at timestamptz;

comment on column public.invoices.sent_at is
  'When the invoice was first marked sent to the payer. Idempotent mark-sent does not overwrite. Paid invoices may stamp this without leaving status paid.';

alter table public.invoices
  drop constraint if exists invoices_status_check;

alter table public.invoices
  add constraint invoices_status_check
  check (status in ('issued', 'sent', 'paid', 'void'));

create index if not exists idx_invoices_status_issued
  on public.invoices (status, issued_at desc, created_at desc);
