-- Zailom Pay: KYC aprovado só com prova da Z2PAY + trava de dados.
--
-- Regra (2026-12-26): aprovação manual/de painel, de provedor
-- genérico ou simulada em sandbox NUNCA aprova recebedor real.
-- "approved" só existe com provider_status='active' provado por
-- webhook assinado ou sincronização (GET /recipients/:id) da Z2PAY,
-- com fonte, data e ambiente registrados; prova de sandbox não vale
-- em produção (nem o contrário). Dados do recebedor travam depois do
-- envio à Z2PAY/aprovação: alteração só suporte/admin auditado.
-- Idempotente; aplicada no start (index.js).

alter table public.zp_provider_recipients
  add column if not exists kyc_verified_at timestamptz,
  add column if not exists kyc_verification_source text,
  add column if not exists kyc_environment text,
  add column if not exists recipient_data_locked_at timestamptz;

-- Auditoria de alterações/bloqueios de dados do recebedor: só nomes
-- de campo e motivo do suporte, nunca valores pessoais.
create table if not exists public.zp_recipient_audit_events (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid references public.zp_participants(id) on delete restrict,
  actor_type text not null check (actor_type in ('product','admin','system')),
  actor_id text,
  product_code text,
  action text not null,
  fields text[] not null default '{}',
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists zp_recipient_audit_participant_idx
  on public.zp_recipient_audit_events (participant_id, created_at desc);

-- Limpa a simulação antiga: ela não é prova de nada.
update public.zp_participants
   set metadata = coalesce(metadata, '{}'::jsonb)
        - 'kycSimulation' - 'kycSimulationStatus' - 'kycSimulationAt',
       updated_at = now()
 where metadata ? 'kycSimulation';

-- Aprovado sem prova Z2PAY (manual/sandbox/provedor genérico, ou
-- active sem fonte/ambiente conhecidos) volta para pendente: terá de
-- ser provado de novo por webhook/sync no ambiente certo. Nada é
-- promovido a aprovado por esta migration.
update public.zp_provider_recipients
   set kyc_status = 'pending',
       onboarding_status = case
         when onboarding_status = 'approved' then 'pending'
         else onboarding_status end,
       kyc_verified_at = null,
       kyc_verification_source = null,
       kyc_environment = null,
       updated_at = now()
 where provider_code = 'z2pay'
   and (kyc_status = 'approved' or onboarding_status = 'approved')
   and not (
     provider_status = 'active'
     and kyc_verified_at is not null
     and kyc_verification_source in ('z2pay_webhook', 'z2pay_sync')
     and kyc_environment in ('sandbox', 'production'));

-- Participante aprovado sem nenhum vínculo com prova também volta.
update public.zp_participants p
   set kyc_status = 'pending', updated_at = now()
 where p.kyc_status = 'approved'
   and not exists (
     select 1 from public.zp_provider_recipients r
      where r.participant_id = p.id and r.provider_code = 'z2pay'
        and r.kyc_status = 'approved' and r.provider_status = 'active'
        and r.kyc_verified_at is not null
        and r.kyc_verification_source in ('z2pay_webhook', 'z2pay_sync')
        and r.kyc_environment in ('sandbox', 'production'));

-- Quem já foi enviado à Z2PAY já está travado.
update public.zp_provider_recipients
   set recipient_data_locked_at = coalesce(recipient_data_locked_at, created_at)
 where provider_code = 'z2pay' and external_recipient_id is not null;

-- Link KYC é efêmero e gerado automaticamente: o guardado à mão sai.
update public.zp_provider_recipients
   set kyc_url = null, kyc_url_expires_at = null, updated_at = now()
 where kyc_url is not null;

-- Trava no banco: nenhum caminho (painel, API, script) grava
-- "approved" sem prova completa da Z2PAY.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'zp_provider_recipients_kyc_proof_check'
       and conrelid = 'public.zp_provider_recipients'::regclass) then
    alter table public.zp_provider_recipients
      add constraint zp_provider_recipients_kyc_proof_check check (
        (kyc_status <> 'approved' and onboarding_status <> 'approved')
        or (
          provider_code = 'z2pay'
          and provider_status = 'active'
          and kyc_verified_at is not null
          and kyc_verification_source in ('z2pay_webhook', 'z2pay_sync')
          and kyc_environment in ('sandbox', 'production')
        ));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'zp_provider_recipients_kyc_source_check'
       and conrelid = 'public.zp_provider_recipients'::regclass) then
    alter table public.zp_provider_recipients
      add constraint zp_provider_recipients_kyc_source_check check (
        kyc_verification_source is null
        or kyc_verification_source in ('z2pay_webhook', 'z2pay_sync'));
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'zp_provider_recipients_kyc_environment_check'
       and conrelid = 'public.zp_provider_recipients'::regclass) then
    alter table public.zp_provider_recipients
      add constraint zp_provider_recipients_kyc_environment_check check (
        kyc_environment is null
        or kyc_environment in ('sandbox', 'production'));
  end if;
end $$;

-- Trava de dados no banco: identidade do recebedor enviado/aprovado
-- não muda por caminho comum. Suporte/admin auditado abre a trava só
-- na própria transação (set_config local) e a API grava a auditoria.
create or replace function public.zp_guard_recipient_data_lock()
returns trigger
language plpgsql
as $$
begin
  if coalesce(current_setting('zailom.support_recipient_update', true), '') = 'on' then
    return new;
  end if;
  if (new.tax_id is distinct from old.tax_id
      or new.email is distinct from old.email
      or new.display_name is distinct from old.display_name
      or coalesce(new.metadata->>'personName', '') is distinct from coalesce(old.metadata->>'personName', '')
      or coalesce(new.metadata->>'phone', '') is distinct from coalesce(old.metadata->>'phone', '')
      or coalesce(new.metadata->>'pixKey', '') is distinct from coalesce(old.metadata->>'pixKey', '')
      or coalesce(new.metadata->>'pixKeyType', '') is distinct from coalesce(old.metadata->>'pixKeyType', ''))
     and exists (
       select 1 from public.zp_provider_recipients r
        where r.participant_id = old.id and r.provider_code = 'z2pay'
          and r.external_recipient_id is not null) then
    raise exception 'recipient_data_locked'
      using errcode = 'P0001',
            hint = 'Dados do recebedor travados apos o envio/aprovacao; alteracao somente via suporte/admin auditado.';
  end if;
  return new;
end;
$$;

drop trigger if exists zp_participants_recipient_data_lock
  on public.zp_participants;
create trigger zp_participants_recipient_data_lock
  before update on public.zp_participants
  for each row execute function public.zp_guard_recipient_data_lock();

comment on column public.zp_provider_recipients.kyc_verified_at is
  'Quando webhook/sync da Z2PAY provou status active; sem isto nao ha KYC aprovado.';
comment on column public.zp_provider_recipients.kyc_verification_source is
  'z2pay_webhook ou z2pay_sync; manual/painel/sandbox simulado nunca aprovam.';
comment on column public.zp_provider_recipients.kyc_environment is
  'Ambiente da prova (sandbox/production); prova de um nao vale no outro.';
comment on column public.zp_provider_recipients.recipient_data_locked_at is
  'Envio a Z2PAY/aprovacao trava os dados; alteracao so suporte/admin auditado.';
comment on table public.zp_recipient_audit_events is
  'Auditoria de trava/alteracao de dados do recebedor (campos e motivo, sem valores pessoais).';
