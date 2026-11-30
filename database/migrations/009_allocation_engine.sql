-- Versioned split/allocation rules. This is the Zailom source of truth;
-- the provider receives a frozen split snapshot when a payment is created.

create table if not exists public.zp_allocation_rules (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  organization_id uuid references public.zp_organizations(id) on delete restrict,
  event_type text not null,
  version integer not null check (version > 0),
  status text not null default 'draft' check (status in ('draft','active','archived')),
  fee_allocation_mode text not null default 'platform'
    check (fee_allocation_mode in ('platform','recipients','proportional')),
  chargeback_liability_mode text not null default 'split'
    check (chargeback_liability_mode in ('platform','recipients','split')),
  residual_participant_id uuid references public.zp_participants(id) on delete restrict,
  residual_chargeback_liable boolean not null default false,
  currency char(3) not null default 'BRL',
  valid_from timestamptz,
  valid_until timestamptz,
  created_by uuid references public.zp_auth_users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(product_id,organization_id,event_type,version),
  check (valid_until is null or valid_from is null or valid_until > valid_from)
);
create index if not exists zp_allocation_rules_lookup_idx
  on public.zp_allocation_rules(product_id,organization_id,event_type,status);

create unique index if not exists zp_allocation_rules_one_active_scope
  on public.zp_allocation_rules(
    product_id,
    coalesce(organization_id,'00000000-0000-0000-0000-000000000000'::uuid),
    event_type
  ) where status='active';

create table if not exists public.zp_allocation_rule_items (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references public.zp_allocation_rules(id) on delete restrict,
  participant_id uuid not null references public.zp_participants(id) on delete restrict,
  allocation_kind text not null check (allocation_kind in ('percentage','fixed')),
  allocation_value bigint not null check (allocation_value > 0),
  chargeback_liable boolean not null default false,
  position integer not null default 0,
  created_at timestamptz not null default now(),
  unique(rule_id,participant_id),
  check (allocation_kind <> 'percentage' or allocation_value <= 10000)
);
create index if not exists zp_allocation_rule_items_rule_idx
  on public.zp_allocation_rule_items(rule_id,position);

create table if not exists public.zp_allocation_snapshots (
  id uuid primary key default gen_random_uuid(),
  ledger_transaction_id uuid not null unique references public.zp_ledger_transactions(id) on delete restrict,
  allocation_rule_id uuid references public.zp_allocation_rules(id) on delete restrict,
  rule_version integer,
  provider_code text,
  provider_split_id text,
  snapshot jsonb not null,
  created_at timestamptz not null default now()
);
comment on table public.zp_allocation_snapshots is
  'Immutable commercial split snapshot attached to the financial transaction; later rule edits never rewrite previous sales.';
