-- Zailom Pay: estorno parcial de cobrança paga (política de
-- cancelamento com retenção % no Booking: ex. devolve 50% de
-- R$ 100 e retém o restante). A reversão do split é proporcional a
-- todas as fatias (empresa, autônomo e taxa Zailom), pelo maior
-- resto em centavos — a soma revertida é exatamente o valor
-- estornado e o retido de cada fatia continua no saldo dela.
--
-- Modelo:
-- - zp_charge_refunds.amount_minor passa a ser o valor DESTE
--   estorno (pode ser menor que o total); charge_amount_minor guarda
--   o total da cobrança, refunded_before_minor o já devolvido antes
--   dele, total_refunded_minor o acumulado confirmado incluindo
--   ele, is_partial marca amount < total e split_reversal o plano
--   proporcional auditável [{beneficiary_type, participant_id,
--   amount_minor, retained_amount_minor, ...}].
-- - zp_charge_split_entries ganha refunded_amount_minor (parte já
--   revertida de forma confirmada) e refund_pending_amount_minor
--   (parte retida por estorno em processamento). Saldo sacável da
--   fatia paga = amount - refunded - refund_pending; o retido da
--   política nunca sai do saldo. Fatia totalmente revertida vira
--   'reversed'; totalmente retida, 'refund_pending'; parcial
--   continua 'paid' com os valores parciais nas colunas novas.
-- - Vários estornos parciais confirmados por cobrança são
--   permitidos (sucessivos, até o total); só UM processing por vez.
-- Aplicada no start (index.js), como as demais; idempotente para
-- reaplicação manual segura.

alter table public.zp_charge_refunds
  add column if not exists is_partial boolean not null default false,
  add column if not exists charge_amount_minor bigint,
  add column if not exists refunded_before_minor bigint not null default 0
    check (refunded_before_minor >= 0),
  add column if not exists total_refunded_minor bigint not null default 0
    check (total_refunded_minor >= 0),
  add column if not exists split_reversal jsonb not null default '[]'::jsonb;

-- Linhas anteriores eram sempre integrais: total da cobrança é o
-- próprio amount e, se já refunded, o acumulado é o total.
update public.zp_charge_refunds
   set charge_amount_minor = coalesce(charge_amount_minor, amount_minor),
       total_refunded_minor = case
         when status = 'refunded'
           then greatest(total_refunded_minor, amount_minor)
         else total_refunded_minor end
 where charge_amount_minor is null
    or (status = 'refunded' and total_refunded_minor < amount_minor);

alter table public.zp_charge_split_entries
  add column if not exists refunded_amount_minor bigint not null default 0
    check (refunded_amount_minor >= 0),
  add column if not exists refund_pending_amount_minor bigint not null default 0
    check (refund_pending_amount_minor >= 0);

-- Backfill do modelo anterior (status era tudo-ou-nada): fatia
-- reversed já reverteu tudo; fatia refund_pending estava retida
-- por inteiro. greatest() torna a reaplicação segura sem desfazer
-- progresso parcial posterior.
update public.zp_charge_split_entries
   set refunded_amount_minor = greatest(refunded_amount_minor, amount_minor),
       refund_pending_amount_minor = 0
 where status = 'reversed';
update public.zp_charge_split_entries
   set refund_pending_amount_minor = greatest(
         refund_pending_amount_minor,
         amount_minor - refunded_amount_minor)
 where status = 'refund_pending';

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.zp_charge_split_entries'::regclass
       and conname = 'zp_charge_split_entries_refund_amounts_check'
  ) then
    alter table public.zp_charge_split_entries
      add constraint zp_charge_split_entries_refund_amounts_check
      check (refunded_amount_minor + refund_pending_amount_minor
             <= amount_minor);
  end if;
end $$;

-- Um estorno vivo por cobrança vira: um PROCESSING por vez.
-- Refunded parciais anteriores não bloqueiam o próximo parcial.
drop index if exists public.zp_charge_refunds_live_charge_idx;
create unique index if not exists zp_charge_refunds_processing_charge_idx
  on public.zp_charge_refunds (charge_id)
  where status = 'processing';

comment on column public.zp_charge_refunds.is_partial is
  'true quando amount_minor é menor que o total da cobrança (retenção da política de cancelamento); a cobrança segue paga com o retido.';
comment on column public.zp_charge_refunds.split_reversal is
  'Plano proporcional de reversão do split deste estorno: por fatia, amount_minor revertido e retained_amount_minor que fica no saldo.';
comment on column public.zp_charge_split_entries.refunded_amount_minor is
  'Parte da fatia já revertida por estorno confirmado (proporcional em estorno parcial; amount_minor inteiro no integral).';
comment on column public.zp_charge_split_entries.refund_pending_amount_minor is
  'Parte da fatia retida (não sacável) por estorno em processamento; o retido da política fora desta parte continua no saldo.';
