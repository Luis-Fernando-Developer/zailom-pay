-- Zailom Pay: cobranças do contrato com o Booking (docs/booking-contrato.md).
-- POST /v1/charges idempotente, divisão com repasse direto na chave PIX,
-- estorno com reversão da divisão e webhook assinado via outbox.
-- Valores em centavos inteiros. Aplicada automaticamente na inicialização
-- da API (lista em backend/src/index.js), como as demais migrações.

create table if not exists public.zp_charges (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  external_reference text not null,
  idempotency_key text not null,
  request_hash char(64) not null,
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'BRL',
  method text not null check (method in ('PIX','CREDIT_CARD','DEBIT_CARD','BOLETO')),
  status text not null default 'pending'
    check (status in ('pending','paid','refunded','cancelled','failed','expired','charged_back')),
  description text,
  payer jsonb not null default '{}'::jsonb,
  recipients jsonb not null default '{}'::jsonb,
  split jsonb not null default '{}'::jsonb,
  return_url text,
  metadata jsonb not null default '{}'::jsonb,
  provider_code text not null,
  provider_charge_id text,
  checkout_url text,
  pix_qr_code text,
  pix_payload text,
  bank_slip_url text,
  checkout_token_hash char(64),
  paid_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, environment, idempotency_key),
  unique (product_id, environment, external_reference)
);
create index if not exists zp_charges_recent_idx
  on public.zp_charges (product_id, created_at desc);
create index if not exists zp_charges_status_idx
  on public.zp_charges (status, created_at desc);

-- Divisão congelada na criação: uma linha por beneficiário com parte > 0.
-- pending -> paid (repasse executado/confirmado) -> reversed (estorno).
create table if not exists public.zp_charge_split_entries (
  id uuid primary key default gen_random_uuid(),
  charge_id uuid not null references public.zp_charges(id) on delete restrict,
  beneficiary_type text not null check (beneficiary_type in ('company','autonomous','zailom_fee')),
  amount_minor bigint not null check (amount_minor > 0),
  pix_key text,
  account_id text,
  status text not null default 'pending'
    check (status in ('pending','paid','reversed','cancelled')),
  paid_at timestamptz,
  reversed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (charge_id, beneficiary_type)
);

create table if not exists public.zp_charge_status_events (
  id uuid primary key default gen_random_uuid(),
  charge_id uuid not null references public.zp_charges(id) on delete restrict,
  from_status text,
  to_status text not null,
  source text not null check (source in ('api','sandbox','provider_webhook','admin')),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists zp_charge_status_events_charge_idx
  on public.zp_charge_status_events (charge_id, created_at desc);

-- Outbox do webhook de saída para o Booking: gravado na mesma transação
-- da mudança de status; entrega com assinatura HMAC e retentativas.
-- event_id é único: reenvio é seguro (Booking deduplica pelo id).
create table if not exists public.zp_webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  charge_id uuid not null references public.zp_charges(id) on delete restrict,
  product_code text not null,
  event_id text not null unique,
  event_type text not null,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending','delivered','failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  last_http_status integer,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists zp_webhook_deliveries_due_idx
  on public.zp_webhook_deliveries (next_attempt_at) where status = 'pending';

comment on table public.zp_charges is
  'Cobranças do contrato Booking x Pay. Sandbox nunca movimenta dinheiro real; status pago real só com confirmação do provedor.';
comment on table public.zp_charge_split_entries is
  'Divisão congelada por beneficiário; repasse direto na chave PIX ou conta; estorno reverte todas as linhas.';
comment on table public.zp_webhook_deliveries is
  'Outbox do webhook assinado para o produto; 200=recebido, outro código=retry com backoff.';
