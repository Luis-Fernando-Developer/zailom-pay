-- Zailom Pay: mesmo titular em mais de um papel (empresa no CPF do
-- dono, socio, autonomo) reaproveita o mesmo recebedor/KYC na Z2PAY.
-- Participante e saldo continuam separados por papel; so o vinculo
-- com o provedor e compartilhado. Idempotente; aplicada no start.

-- O vinculo externo deixa de ser unico: varios participantes do
-- mesmo documento apontam para o mesmo recebedor do provedor.
do $$
declare
  v_constraint record;
  v_index record;
begin
  for v_constraint in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace nsp on nsp.oid = rel.relnamespace
     where nsp.nspname = 'public'
       and rel.relname = 'zp_provider_recipients'
       and con.contype = 'u'
       and (
         select array_agg(att.attname::text order by att.attname::text)
           from unnest(con.conkey) as key(attnum)
           join pg_attribute att
             on att.attrelid = rel.oid and att.attnum = key.attnum
       ) = array['external_recipient_id', 'provider_code']
  loop
    execute format(
      'alter table public.zp_provider_recipients drop constraint %I',
      v_constraint.conname);
  end loop;

  for v_index in
    select idx.indexname
      from pg_indexes idx
     where idx.schemaname = 'public'
       and idx.tablename = 'zp_provider_recipients'
       and idx.indexdef ilike 'create unique index%'
       and idx.indexdef ilike '%provider_code%'
       and idx.indexdef ilike '%external_recipient_id%'
  loop
    execute format('drop index if exists public.%I', v_index.indexname);
  end loop;
end $$;

create index if not exists zp_provider_recipients_external_idx
  on public.zp_provider_recipients (provider_code, external_recipient_id)
  where external_recipient_id is not null;

-- Participante cujo documento ja tem organizacao canonica passa a
-- apontar para ela (corrige a colisao ao trocar CPF/CNPJ errado).
update public.zp_participants p
   set organization_id = o.id, updated_at = now()
  from public.zp_organizations o
 where o.tax_id = p.tax_id
   and p.tax_id is not null
   and p.organization_id is distinct from o.id;

update public.zp_product_organization_links l
   set organization_id = p.organization_id, updated_at = now()
  from public.zp_participants p
 where p.id = l.participant_id
   and l.organization_id is distinct from p.organization_id;

-- Backfill: participante sem vinculo, mas com o mesmo documento de
-- quem ja tem recebedor, herda o vinculo/KYC do mesmo titular.
with source as (
  select distinct on (p.tax_id)
         p.tax_id, r.external_recipient_id, r.onboarding_status,
         r.kyc_status, r.provider_status, r.pix_key_type, r.pix_key,
         r.contract_signature_required
    from public.zp_participants p
    join public.zp_provider_recipients r
      on r.participant_id = p.id and r.provider_code = 'z2pay'
   where p.tax_id is not null and r.external_recipient_id is not null
   order by p.tax_id, (r.kyc_status = 'approved') desc, r.created_at asc
), inserted as (
  insert into public.zp_provider_recipients
    (participant_id, provider_code, external_recipient_id,
     onboarding_status, kyc_status, provider_status, pix_key_type,
     pix_key, contract_signature_required, last_synced_at)
  select p.id, 'z2pay', s.external_recipient_id, s.onboarding_status,
         s.kyc_status, s.provider_status, s.pix_key_type, s.pix_key,
         s.contract_signature_required, now()
    from public.zp_participants p
    join source s on s.tax_id = p.tax_id
   where not exists (
     select 1 from public.zp_provider_recipients r
      where r.participant_id = p.id and r.provider_code = 'z2pay')
  returning participant_id, kyc_status
)
update public.zp_participants p
   set kyc_status = i.kyc_status, updated_at = now()
  from inserted i
 where p.id = i.participant_id;

comment on index public.zp_provider_recipients_external_idx is
  'Mesmo recebedor Z2PAY pode ser compartilhado por participantes do mesmo titular em papeis diferentes; saldo segue por participante.';
