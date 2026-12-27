-- Zailom Pay: estorno integral auditável de cobrança paga
-- (cancelamento de agendamento pago online, Pix/cartão/boleto via
-- Z2PAY). Um registro por tentativa de estorno, idempotente pela
-- chave do Booking; status real processing/refunded/failed — falha
-- do provedor grava failed (não finge sucesso) e repetir com a mesma
-- chave devolve o mesmo registro, sem duplicar no provedor.
-- Durante processing as fatias da divisão ficam 'refund_pending'
-- (fora do saldo sacável); confirmado revertem ('reversed', podendo
-- negativar quem já sacou); falha definitiva sem devolução parcial
-- devolve as fatias a 'paid'. Aplicada no start (index.js), como as
-- demais; idempotente para reaplicação manual segura.

create table if not exists public.zp_charge_refunds (
  id uuid primary key default gen_random_uuid(),
  charge_id uuid not null references public.zp_charges(id) on delete restrict,
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  idempotency_key text not null,
  request_hash char(64) not null,
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'BRL',
  reason text not null,
  status text not null default 'processing'
    check (status in ('processing','refunded','failed')),
  provider_code text not null,
  provider_refund_ids jsonb not null default '[]'::jsonb,
  provider_status text,
  refunded_amount_minor bigint not null default 0
    check (refunded_amount_minor >= 0),
  failure_code text,
  failure_message text,
  attempts integer not null default 0 check (attempts >= 0),
  last_attempt_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, environment, idempotency_key)
);
-- No máximo um estorno vivo (processing/refunded) por cobrança:
-- repetir com outra chave devolve o existente, nunca duplica.
-- failed não bloqueia: nova chave = nova tentativa.
create unique index if not exists zp_charge_refunds_live_charge_idx
  on public.zp_charge_refunds (charge_id)
  where status in ('processing','refunded');
create index if not exists zp_charge_refunds_charge_idx
  on public.zp_charge_refunds (charge_id, created_at desc);
create index if not exists zp_charge_refunds_processing_idx
  on public.zp_charge_refunds (created_at)
  where status = 'processing';

-- Fatias retidas durante o estorno: novo status da divisão.
-- A constraint antiga de status é localizada pelo conteúdo (o nome
-- pode divergir no banco vivo) e substituída pela lista completa.
do $$
declare
  constraint_row record;
begin
  for constraint_row in
    select conname
      from pg_constraint
     where conrelid = 'public.zp_charge_split_entries'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%status%'
       and pg_get_constraintdef(oid) like '%reversed%'
  loop
    execute format(
      'alter table public.zp_charge_split_entries drop constraint %I',
      constraint_row.conname);
  end loop;
end $$;
alter table public.zp_charge_split_entries
  drop constraint if exists zp_charge_split_entries_status_check;
alter table public.zp_charge_split_entries
  add constraint zp_charge_split_entries_status_check
  check (status in ('pending','paid','refund_pending','reversed','cancelled'));

-- Cobranças já estornadas antes desta migração ganham o registro
-- histórico (repetir o estorno devolve refunded, sem nova chamada).
insert into public.zp_charge_refunds
  (charge_id, product_id, environment, idempotency_key, request_hash,
   amount_minor, currency, reason, status, provider_code,
   refunded_amount_minor, completed_at)
select c.id, c.product_id, c.environment,
       'legacy-refund:' || c.id::text,
       md5('legacy-refund:' || c.id::text) || md5(c.id::text),
       c.amount_minor, c.currency,
       'Estorno anterior ao registro auditável de estornos',
       'refunded', c.provider_code, c.amount_minor,
       coalesce(c.refunded_at, c.updated_at, now())
  from public.zp_charges c
 where c.status = 'refunded'
on conflict do nothing;

comment on table public.zp_charge_refunds is
  'Tentativas de estorno integral por cobrança: idempotente pela chave do produto, status real processing/refunded/failed, retenção da divisão durante o processamento e reversão na confirmação do provedor.';
comment on column public.zp_charge_split_entries.status is
  'pending -> paid (saldo) -> refund_pending (retido, não sacável, durante o estorno) -> reversed (estorno confirmado) ou de volta a paid (falha definitiva); cancelled sem pagamento.';
