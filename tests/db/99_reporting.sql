-- Reporting: who may read the figures, a key's whole life, and that no table can hold personal data.
\ir _helpers.sql
\ir _fixtures.sql
\set HQ 00000000-0000-0000-0000-0000000000f1
\set FIN 00000000-0000-0000-0000-0000000000f3
\set OPS 00000000-0000-0000-0000-0000000000f2
\set OWNER 00000000-0000-0000-0000-0000000000a1
create function t.hq(aal text default 'aal2') returns void language sql as $$ select t.as_claims('00000000-0000-0000-0000-0000000000f1', jsonb_build_object('aal', aal)) $$;
create temp table k (v text); grant all on k to public;
create function t.use() returns uuid language sql as $$ select public.use_report_key(encode(extensions.digest((select v from k), 'sha256'), 'hex')) $$;
grant execute on all functions in schema t to public;

select t.as_service();
select t.ok(not app_private.switch_on('report_feed'), 'reporting: the feed is off after the migration');

-- the page
select t.as_user(:'OPS'); select t.throws('select public.insights(28)', '42501', 'reporting: a dispatcher cannot read the figures');
select t.as_user(:'OWNER'); select t.throws('select public.insights(28)', '42501', 'reporting: nor a merchant');
select t.as_user(null); select t.throws('select public.insights(28)', '42501', 'reporting: nor an anonymous caller');
select t.hq(); select t.throws('select public.insights(90)', '22023', 'reporting: only the offered periods');
select t.ok(jsonb_array_length(public.insights(28)->'daily') = 56, 'reporting: every day of both periods is there, also the empty ones');

-- keys
select t.throws($$select public.create_report_key('Power BI')$$, 'Settings first', 'reporting: no key while the switch is off');
select t.hq('aal1'); select t.throws($$select public.create_report_key('Power BI')$$, 'multi-factor', 'reporting: a key needs two-factor verification');
select t.hq(); select public.set_switch('report_feed', true, 'database test');
select t.throws($$select public.create_report_key('x')$$, '22023', 'reporting: a key needs a name');
insert into k select public.create_report_key('Power BI');
select t.ok((select v ~ '^rgr_[0-9a-f]{48}$' from k), 'reporting: the owner gets a key');
select t.ok((select count(*) = 1 and bool_and(hint = right((select v from k), 4)) from public.list_report_keys()), 'reporting: the list shows its last four signs only');
select t.throws($$select public.use_report_key('00')$$, '42501', 'reporting: nobody signed in can look up a key');
select t.throws($$select * from public.report_rows('deliveries', current_date, current_date, 10)$$, '42501', 'reporting: nor read the feed directly');
select t.throws('select * from app_private.report_keys', '42501', 'reporting: nor the table of keys');
select t.throws($$select * from app_private.report_deliveries(current_date, current_date)$$, '42501', 'reporting: nor the tables underneath');
select t.as_claims(:'FIN', '{"aal":"aal2"}');
select t.throws($$select public.create_report_key('Mine')$$, '42501', 'reporting: Finance cannot make a key'); select t.ok((select count(*) = 0 from public.list_report_keys()), 'reporting: nor see them');
select t.as_service();
select t.ok(not exists (select 1 from app_private.report_keys where key_hash::text like '%' || (select v from k) || '%') and exists (select 1 from public.audit_events where action = 'report_key.created'), 'reporting: only the hash is kept, and the audit trail has it');
select t.ok(t.use() is not null, 'reporting: the key works');
update app_private.settings set value = 'false' where key = 'switch.report_feed';
select t.ok(t.use() is null, 'reporting: not while the switch is off'); update app_private.settings set value = 'true' where key = 'switch.report_feed';
reset role; update public.organization_memberships set status = 'suspended' where user_id = :'HQ';
select t.as_service(); select t.ok(t.use() is null, 'reporting: it ends with the access of its maker');
reset role; update public.organization_memberships set status = 'active' where user_id = :'HQ';
select t.hq(); select public.revoke_report_key((select id from public.list_report_keys())); select t.throws($$select public.revoke_report_key(gen_random_uuid())$$, 'P0002', 'reporting: an unknown key cannot be turned off');
select t.as_service(); select t.ok(t.use() is null, 'reporting: a key that was turned off is dead');

-- the feed
select t.throws($$select * from public.report_rows('profiles', current_date, current_date, 10)$$, 'P0002', 'reporting: no other table can be asked for');
select t.throws($$select * from public.report_rows('dates', current_date, current_date - 1, 10)$$, '22023', 'reporting: the first day comes first');
select t.ok((select count(*) = 3 from public.report_rows('dates', '2027-01-01', '2027-01-09', 3, 6)), 'reporting: pages follow each other');
reset role;
select t.ok((select string_agg(a, ',' order by a) from (select unnest(proargnames) a from pg_proc where oid in ('app_private.report_deliveries(date,date)'::regprocedure, 'app_private.report_routes(date,date)'::regprocedure)) x where a ~ 'name|phone|email|address|instruction|note|lat|lng|user|comment|contact') is null,
  'reporting: no column for a person, an address or a note');
