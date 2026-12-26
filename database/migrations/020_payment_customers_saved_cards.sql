-- Zailom Pay: cartão salvo Z2PAY (Tokenizer tok_ uso único -> crd_
-- reutilizável). Mapping cliente do Booking (external_customer_id)
-- -> cliente Z2PAY (cust_), escopado por produto+ambiente, e cache
-- mascarado dos cartões p/ validar o dono sem confiar no cliente.
-- Nunca PAN, CVV ou tok_: só bandeira/últimos 4/titular/validade.
-- Aplicada automaticamente na inicialização (lista em index.js).

create table if not exists public.zp_payment_customers (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  external_customer_id text not null,
  provider_code text not null default 'z2pay' check (provider_code = 'z2pay'),
  provider_customer_id text not null check (provider_customer_id like 'cust\_%'),
  payer_document_hash char(64),
  payer_email_hash char(64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, environment, external_customer_id),
  unique (product_id, environment, provider_customer_id)
);

create table if not exists public.zp_saved_cards (
  id uuid primary key default gen_random_uuid(),
  payment_customer_id uuid not null
    references public.zp_payment_customers(id) on delete restrict,
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  external_customer_id text not null,
  provider_customer_id text not null,
  provider_card_id text not null check (provider_card_id like 'crd\_%'),
  brand text,
  last4 char(4) check (last4 is null or last4 ~ '^[0-9]{4}$'),
  holder_name text,
  exp_month integer check (exp_month is null or exp_month between 1 and 12),
  exp_year integer check (exp_year is null or exp_year between 2000 and 2100),
  status text not null default 'active' check (status in ('active','disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, environment, provider_card_id)
);
create index if not exists zp_saved_cards_customer_idx
  on public.zp_saved_cards (product_id, environment, external_customer_id, status);

-- Cobrança que usou/salvou cartão: só o mascarado volta na resposta.
alter table public.zp_charges
  add column if not exists external_customer_id text,
  add column if not exists provider_customer_id text,
  add column if not exists saved_card_id text,
  add column if not exists saved_card jsonb;

comment on table public.zp_payment_customers is
  'Cliente do produto (external) -> cust_ Z2PAY, por ambiente. Documento/e-mail só como hash.';
comment on table public.zp_saved_cards is
  'Cache mascarado do crd_ Z2PAY p/ validar o dono. Nunca PAN/CVV/tok_.';
