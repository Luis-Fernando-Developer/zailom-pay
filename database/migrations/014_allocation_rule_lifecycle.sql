alter table public.zp_allocation_rules drop constraint if exists zp_allocation_rules_status_check;
alter table public.zp_allocation_rules add constraint zp_allocation_rules_status_check check (status in ('draft','inactive','active','archived'));
alter table public.zp_allocation_rules alter column status set default 'inactive';
update public.zp_allocation_rules set status='inactive' where status in ('draft','archived');
drop index if exists public.zp_allocation_rules_one_active_scope;
create unique index zp_allocation_rules_one_active_scope on public.zp_allocation_rules(product_id,coalesce(organization_id,'00000000-0000-0000-0000-000000000000'::uuid),(regexp_replace(event_type,'-v[0-9]+$',''))) where status='active';
