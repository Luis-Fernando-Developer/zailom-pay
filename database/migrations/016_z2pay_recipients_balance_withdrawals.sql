-- Zailom Pay: ligação real com a Z2PAY (docs.z2pay.com) — recebedores
-- KYC, saldo por recebedor e saque. Modelo: cliente paga a transação
-- na conta Z2PAY da plataforma; split entre recebedores aprovados
-- (status active); saldo sai por saque (POST /withdrawals) para a
-- conta bancária validada do recebedor, com a chave PIX do mesmo
-- titular conferida no pedido. Sem KYC aprovado não saca nem é
-- destino de split. Idempotente; aplicada no start (index.js).

-- Cobrança: IDs/status do provedor (txn_/pay_ da Z2PAY).
alter table public.zp_charges
  add column if not exists provider_payment_id text,
  add column if not exists provider_status text;
create index if not exists zp_charges_provider_charge_idx
  on public.zp_charges (provider_code, provider_charge_id)
  where provider_charge_id is not null;

-- Divisão ligada ao recebedor: saldo é a soma das linhas pagas do
-- participante menos os saques vivos dele.
alter table public.zp_charge_split_entries
  add column if not exists participant_id uuid
    references public.zp_participants(id) on delete restrict,
  add column if not exists external_recipient_id text;
create index if not exists zp_charge_split_entries_participant_idx
  on public.zp_charge_split_entries (participant_id, status)
  where participant_id is not null;

-- Recebedor no provedor: status bruto do vínculo, contrato pendente
-- (trava o saque na Z2PAY) e chave PIX cadastrada do titular.
-- Link KYC é efêmero e nunca persistido (kyc_url antiga não é usada).
alter table public.zp_provider_recipients
  add column if not exists provider_status text,
  add column if not exists contract_signature_required boolean not null default false,
  add column if not exists pix_key_type text,
  add column if not exists pix_key text;

-- Saque auditável sobre zp_payout_requests (001): ambiente, chave PIX
-- conferida, taxa/líquido do provedor e hash do pedido p/ idempotência.
-- status: requested -> approved -> processing -> paid; failed/cancelled
-- devolvem o saldo (recusa do provedor entra como failed + failure_code).
alter table public.zp_payout_requests
  add column if not exists environment text not null default 'sandbox'
    check (environment in ('sandbox','production')),
  add column if not exists pix_key_type text,
  add column if not exists pix_key text,
  add column if not exists fee_minor bigint check (fee_minor is null or fee_minor >= 0),
  add column if not exists net_amount_minor bigint
    check (net_amount_minor is null or net_amount_minor >= 0),
  add column if not exists request_hash char(64),
  add column if not exists paid_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();
create index if not exists zp_payout_requests_participant_status_idx
  on public.zp_payout_requests (participant_id, environment, status);

comment on column public.zp_charge_split_entries.participant_id is
  'Recebedor (participante) dono da fatia; base do saldo/saque. Taxa Zailom fica sem participante.';
comment on column public.zp_provider_recipients.provider_status is
  'Status bruto do vínculo na Z2PAY (new/pending/awaiting_liveness/active/refused); active = KYC aprovado.';
comment on table public.zp_payout_requests is
  'Pedidos de saque auditáveis e idempotentes; só com KYC aprovado e saldo, para chave PIX do mesmo titular.';
