-- Zailom Pay: retry seguro do estorno (correção falha na 1ª /
-- passa na 2ª). Ambíguo/transitório não vira mais failed
-- definitivo preso no replay: fica processing com hold mantido e
-- o worker retenta na MESMA linha/chave do provedor, reconciliando
-- antes de re-POST. Colunas de agenda/lease/erro + detalhes por
-- rfd_ (soma devolvida sem duplicar). Aplicada no start
-- (index.js); idempotente para reaplicação manual segura.

alter table public.zp_charge_refunds
  add column if not exists provider_idempotency_key text,
  add column if not exists provider_refund_details jsonb not null default '[]'::jsonb,
  add column if not exists provider_http_status integer,
  add column if not exists last_error_code text,
  add column if not exists last_error_message text,
  add column if not exists retry_count integer not null default 0,
  add column if not exists next_attempt_at timestamptz,
  add column if not exists retry_deadline_at timestamptz,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists manual_queue_at timestamptz;

-- Chave estável do provedor por linha (a mesma em todo retry).
update public.zp_charge_refunds
   set provider_idempotency_key = 'refund:' || id::text
 where provider_idempotency_key is null;

-- Detalhes por rfd_ a partir dos ids já conhecidos (status/valor
-- serão preenchidos na próxima reconciliação; soma legada segue em
-- refunded_amount_minor até lá).
update public.zp_charge_refunds r
   set provider_refund_details = coalesce((
         select jsonb_agg(jsonb_build_object(
                  'id', x, 'status', null, 'amount_minor', null))
           from jsonb_array_elements_text(r.provider_refund_ids) as x), '[]'::jsonb)
 where r.provider_refund_details = '[]'::jsonb
   and jsonb_array_length(r.provider_refund_ids) > 0;

-- Processing preso (sem rfd_ ou sem worker) entra na fila do
-- worker já, com janela nova de 24h p/ não cair direto na manual.
update public.zp_charge_refunds
   set next_attempt_at = coalesce(next_attempt_at, now()),
       retry_deadline_at = coalesce(retry_deadline_at, now() + interval '24 hours')
 where status = 'processing' and manual_queue_at is null;

-- Failed recente de causa transitória/terminal retryável (o caso
-- falha-na-1ª) ganha retry automático na mesma linha, máx. 3x pelo
-- worker; failed antigo não ressuscita sozinho.
update public.zp_charge_refunds r
   set status = 'processing', completed_at = null,
       next_attempt_at = coalesce(r.next_attempt_at, now() + interval '30 seconds'),
       retry_deadline_at = coalesce(r.retry_deadline_at, now() + interval '24 hours')
 where r.status = 'failed'
   and r.next_attempt_at is null
   and r.created_at > now() - interval '24 hours'
   and coalesce(r.failure_code, '') in (
     'refund_refused', 'refund_partial_failed',
     'refund_provider_invalid_response', 'refund_confirmation_pending',
     'refund_processing', 'refund_rate_limited')
   and not exists (
     select 1 from public.zp_charge_refunds live
      where live.charge_id = r.charge_id and live.id <> r.id
        and live.status in ('processing', 'refunded'));

create index if not exists zp_charge_refunds_retry_due_idx
  on public.zp_charge_refunds (next_attempt_at)
  where next_attempt_at is not null and manual_queue_at is null;
create index if not exists zp_charge_refunds_manual_queue_idx
  on public.zp_charge_refunds (manual_queue_at)
  where manual_queue_at is not null;

comment on column public.zp_charge_refunds.next_attempt_at is
  'Próxima tentativa automática do worker de estorno (backoff 30s..1h + jitter, Retry-After prevalece); null = sem retry agendado.';
comment on column public.zp_charge_refunds.retry_deadline_at is
  'Teto de 24h do retry automático ambíguo/transitório; depois fila manual sem liberar o hold.';
comment on column public.zp_charge_refunds.manual_queue_at is
  'Fila manual: janela esgotada ou erro não-retryável; hold mantido até decisão manual/webhook.';
comment on column public.zp_charge_refunds.lease_owner is
  'Lease de execução do estorno (replay/polling/worker): uma execução por vez, expira em 2 min.';
comment on column public.zp_charge_refunds.provider_refund_details is
  'Detalhe por rfd_ do provedor [{id,status,amount_minor}]: soma devolvida conta cada rfd_ uma vez.';
