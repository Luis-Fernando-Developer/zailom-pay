-- Zailom Pay integration control plane.
-- Provider credentials remain in environment/secret manager, never in PostgreSQL.

create table if not exists public.zp_provider_connections (
  id uuid primary key default gen_random_uuid(),
  provider_code text not null,
  environment text not null check (environment in ('sandbox','production')),
  enabled boolean not null default false,
  account_reference text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(provider_code, environment)
);

create table if not exists public.zp_product_api_keys (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  name text not null,
  environment text not null check (environment in ('sandbox','production')),
  key_prefix text not null,
  key_hash char(64) not null unique,
  scopes text[] not null,
  status text not null default 'active' check (status in ('active','revoked')),
  expires_at timestamptz,
  last_used_at timestamptz,
  created_by uuid references public.zp_auth_users(id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check (length(trim(name)) between 2 and 100),
  check (cardinality(scopes) > 0)
);
create index if not exists zp_product_api_keys_product_idx
  on public.zp_product_api_keys(product_id, environment, status, created_at desc);

create table if not exists public.zp_provider_operations (
  id uuid primary key default gen_random_uuid(),
  provider_code text not null,
  product_id uuid references public.zp_products(id) on delete restrict,
  organization_id uuid references public.zp_organizations(id) on delete restrict,
  operation_type text not null,
  idempotency_key text not null,
  status text not null default 'queued'
    check (status in ('queued','processing','succeeded','failed','unknown')),
  external_resource_id text,
  request_payload jsonb not null default '{}'::jsonb,
  response_payload jsonb,
  error_code text,
  error_message text,
  attempts integer not null default 0 check (attempts >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(provider_code, idempotency_key)
);
create index if not exists zp_provider_operations_pending_idx
  on public.zp_provider_operations(status, created_at)
  where status in ('queued','processing','unknown');

alter table public.zp_provider_recipients
  add column if not exists kyc_url text,
  add column if not exists kyc_url_expires_at timestamptz,
  add column if not exists holder_verification_status text not null default 'unknown';

comment on table public.zp_product_api_keys is
  'Hashed machine-to-machine credentials for Booking, Flow, Orbit and future Zailom products. Plain keys are shown only once.';
comment on table public.zp_provider_operations is
  'Idempotent provider command journal. Unknown outcomes must be reconciled before retrying money movement.';
