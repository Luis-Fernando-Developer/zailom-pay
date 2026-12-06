-- Product-facing recipient onboarding. External company IDs are scoped by product.
create table if not exists public.zp_product_organization_links (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  external_organization_id text not null,
  organization_id uuid not null references public.zp_organizations(id) on delete restrict,
  participant_id uuid not null references public.zp_participants(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(product_id, external_organization_id),
  unique(product_id, participant_id),
  check (length(trim(external_organization_id)) between 1 and 180)
);
create index if not exists zp_product_organization_links_org_idx
  on public.zp_product_organization_links(organization_id);

alter table public.zp_provider_operations
  add column if not exists next_attempt_at timestamptz,
  add column if not exists last_attempt_at timestamptz;
create index if not exists zp_provider_operations_retry_idx
  on public.zp_provider_operations(next_attempt_at, updated_at)
  where operation_type='recipient.create' and status in ('queued','failed','unknown');

comment on table public.zp_product_organization_links is
  'Maps each product company identifier to its internal Pay organization and participant. No Pay admin account is created for the company.';
