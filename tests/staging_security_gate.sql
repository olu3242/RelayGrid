-- Read-only deployment gate: run on the connected RelayGrid staging database.
-- This does not certify behavioral authorization or production readiness.
do $$
declare missing text;
begin
 select string_agg(required.name, ', ') into missing
 from (values ('organizations'),('organization_memberships'),('territories'),
 ('delivery_orders'),('pilot_events'),('pilot_journal')) required(name)
 left join pg_catalog.pg_class c on c.relname=required.name
 left join pg_catalog.pg_namespace n on n.oid=c.relnamespace and n.nspname='public'
 where n.oid is null or c.relrowsecurity is not true;
 if missing is not null then raise exception 'RLS missing: %', missing; end if;
 if has_function_privilege('anon','public.pilot_step(uuid,uuid,integer,text,jsonb)','EXECUTE') then
  raise exception 'anonymous user can execute pilot_step';
 end if;
 if has_table_privilege('anon','public.pilot_journal','SELECT') then
  raise exception 'anonymous user can read pilot journal';
 end if;
 if has_table_privilege('authenticated','public.pilot_events','INSERT') then
  raise exception 'authenticated user can bypass event RPC';
 end if;
end $$;
select 'PASS: foundational RLS and direct-access gates' as result;
