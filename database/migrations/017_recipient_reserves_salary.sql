-- Zailom Pay: modelo carteira (Luis, 2026-12-23). PIX só no
-- saque/transferência; saldo fica na carteira da empresa/autônomo
-- (divisões pagas). Funcionário fixo não tem carteira: o salário sai
-- da carteira da empresa via PIX nas datas configuradas no Booking.
-- Aqui fica o registro/reserva auditável informada pelo Booking:
-- saldo disponível = divisões pagas - saques - reservas ativas -
-- reservas consumidas; saque da empresa só do não reservado.
-- Execução do salário: a documentação Z2PAY não cobre transferência
-- PIX a terceiro (saque só p/ conta validada do próprio recebedor),
-- então no provider z2pay a execução recusa documentada e a reserva
-- permanece ativa; sandbox simulado marca pago fictício.
-- Idempotente; aplicada no start (index.js).

create table if not exists public.zp_recipient_reserves (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.zp_participants(id) on delete restrict,
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  purpose text not null default 'other' check (purpose in ('salary','other')),
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'BRL',
  status text not null default 'active'
    check (status in ('active','released','consumed','cancelled')),
  external_reference text,
  scheduled_date date,
  beneficiary_name text,
  beneficiary_document text,
  beneficiary_pix_key_type text,
  beneficiary_pix_key text,
  idempotency_key text not null unique,
  request_hash char(64),
  execution_status text not null default 'awaiting_execution'
    check (execution_status in ('awaiting_execution','paid_simulated','refused','released')),
  failure_code text,
  executed_at timestamptz,
  released_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists zp_recipient_reserves_participant_idx
  on public.zp_recipient_reserves (participant_id, environment, status);
create index if not exists zp_recipient_reserves_scheduled_idx
  on public.zp_recipient_reserves (scheduled_date)
  where status = 'active' and purpose = 'salary';

comment on table public.zp_recipient_reserves is
  'Reservas da carteira informadas pelo Booking (salário de fixo sem carteira etc.); saque só do disponível não reservado.';
