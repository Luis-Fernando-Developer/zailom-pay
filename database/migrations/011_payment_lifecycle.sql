do $$ begin
  create type public.zp_payment_status as enum ('created','pending','authorized','paid','failed','cancelled','refunded','chargeback');
exception when duplicate_object then null; end $$;

create table if not exists public.zp_payments (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  organization_id uuid references public.zp_organizations(id) on delete restrict,
  provider_code text,
  external_payment_id text,
  external_reference text,
  amount_minor bigint not null check(amount_minor > 0),
  currency char(3) not null default 'BRL',
  status public.zp_payment_status not null default 'created',
  idempotency_key text not null unique,
  request_hash char(64) not null,
  environment text not null default 'internal' check(environment in ('internal','sandbox','production','simulation')),
  description text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  paid_at timestamptz,
  unique(provider_code,external_payment_id)
);
create index if not exists zp_payments_product_recent_idx on public.zp_payments(product_id,created_at desc);
create index if not exists zp_payments_org_recent_idx on public.zp_payments(organization_id,created_at desc);
create index if not exists zp_payments_status_recent_idx on public.zp_payments(status,created_at desc);

create table if not exists public.zp_payment_status_events (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.zp_payments(id) on delete restrict,
  source text not null check(source in ('provider_webhook','admin_reconciliation','simulator')),
  from_status public.zp_payment_status,
  to_status public.zp_payment_status not null,
  external_event_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique(source,external_event_id)
);
create index if not exists zp_payment_status_events_payment_idx on public.zp_payment_status_events(payment_id,created_at desc);

comment on table public.zp_payments is 'Normalized payment lifecycle. A local payment record is not proof of provider authorization or settlement.';
