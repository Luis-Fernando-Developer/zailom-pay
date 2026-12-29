-- Zailom Pay: realocação idempotente da divisão de uma cobrança
-- (POST /v1/charges/{id}/reallocate-split). Ajusta só as fatias
-- company/autonomous de zp_charge_split_entries; a taxa Zailom
-- (zailom_fee) fica intacta e empresa + profissional + taxa sempre
-- somam o total. Só cobrança pending/paid, quem recebe > 0 com KYC
-- aprovado, numa transação com a mesma trava anti-saque do saque/
-- reserva (advisory withdrawal:<participante>:<ambiente> de todos
-- os afetados) — saldo pode ficar negativo se quem perdeu parte já
-- tinha sacado. Esta tabela é a auditoria e a chave de
-- idempotência: mesma chave + mesmo conteúdo = replay da mesma
-- linha; mesma chave + conteúdo diferente = 409. Aplicada no start
-- (index.js), como as demais; idempotente p/ reaplicação segura.

create table if not exists public.zp_charge_split_reallocations (
  id uuid primary key default gen_random_uuid(),
  charge_id uuid not null references public.zp_charges(id) on delete restrict,
  product_id uuid not null references public.zp_products(id) on delete restrict,
  environment text not null check (environment in ('sandbox','production')),
  idempotency_key text not null,
  request_hash char(64) not null,
  total_amount_minor bigint not null check (total_amount_minor > 0),
  fee_amount_minor bigint not null check (fee_amount_minor >= 0),
  previous_company_amount_minor bigint not null
    check (previous_company_amount_minor >= 0),
  previous_autonomous_amount_minor bigint not null
    check (previous_autonomous_amount_minor >= 0),
  new_company_amount_minor bigint not null
    check (new_company_amount_minor >= 0),
  new_autonomous_amount_minor bigint not null
    check (new_autonomous_amount_minor >= 0),
  -- Snapshot auditável {company, autonomous, zailom_fee} com
  -- participant_id/recipient_id/amount_minor de cada lado
  -- (autonomous null = sem parte do profissional).
  previous_split jsonb not null,
  new_split jsonb not null,
  created_at timestamptz not null default now(),
  unique (product_id, environment, idempotency_key),
  check (previous_company_amount_minor + previous_autonomous_amount_minor
         + fee_amount_minor = total_amount_minor),
  check (new_company_amount_minor + new_autonomous_amount_minor
         + fee_amount_minor = total_amount_minor)
);
create index if not exists zp_charge_split_reallocations_charge_idx
  on public.zp_charge_split_reallocations (charge_id, created_at desc);

comment on table public.zp_charge_split_reallocations is
  'Auditoria/idempotência da realocação de split: fatias company/autonomous ajustadas atomicamente, taxa intacta, soma = total; replay pela chave devolve a mesma linha.';
comment on column public.zp_charge_split_reallocations.fee_amount_minor is
  'Taxa Zailom da cobrança no momento da realocação; nunca muda numa realocação.';
