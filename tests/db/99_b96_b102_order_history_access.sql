-- B96-B102: who may open a proof photo; finding and suspending an account.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
create function t.path(k text) returns text language sql as $$ select 'evidence/10000000-0000-0000-0000-0000000000f0/' || t.id(k) || '/delivery_photo-0123456789abcdef.jpeg' $$;
grant execute on all functions in schema t to public;

-- a person without a business sends a package; the platform owns the order
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids select 'mine', public.create_customer_order(t.order_payload(null), 'b96-customer-1');
select t.as_service('00000000-0000-0000-0000-0000000000e1');
select public.register_evidence_object(t.id('mine'), t.path('mine'), repeat('a', 64), 'image/jpeg', 1000, 'local');

select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok(public.authorize_evidence_access(t.path('mine'))->>'sha256' = repeat('a', 64), 'B96: the sender opens their own proof photo');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.authorize_evidence_access(t.path('mine'))$$, 'evidence not found', 'B96: a merchant cannot open it');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws($$select public.authorize_evidence_access(t.path('mine'))$$, 'evidence not found', 'B96: nor a courier who did not carry it');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws($$select public.authorize_evidence_access(t.path('mine'))$$, 'evidence not found', 'B96: nor finance');
reset role;
select t.ok((select count(*) = 1 from public.evidence_access_log where actor_id = '00000000-0000-0000-0000-0000000000c1' and action = 'view'), 'B96: the opening is logged, the refusals opened nothing');

-- ---------------------------------------------------------------- B98
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal1"}');
select t.throws($$select public.find_account('customer@example.test')$$, 'multi-factor', 'B98: a look-up needs two-factor verification');
select t.throws($$select public.account_overview('00000000-0000-0000-0000-0000000000c1')$$, 'multi-factor', 'B98: and so does reading the account');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.ok(public.find_account(' Customer@Example.test ') = '00000000-0000-0000-0000-0000000000c1', 'B98: found by exact address');
select t.ok(public.find_account('nobody@example.test') is null, 'B98: an unknown address finds nothing');
select t.throws($$select public.find_account('customer')$$, '22023', 'B98: no partial look-up');
select t.ok(public.account_overview('00000000-0000-0000-0000-0000000000a1')->'memberships' @> '[{"organization":"Alamo Florist","role":"owner","status":"active"}]', 'B98: shows memberships');
select public.set_account_status('00000000-0000-0000-0000-0000000000c1', 'suspended', 'chargeback review');
select t.ok(public.account_overview('00000000-0000-0000-0000-0000000000c1') @> '{"status":"suspended","reason":"chargeback review"}', 'B98: shows the suspension and why');
reset role;
select t.ok((select count(*) = 2 from public.audit_events where action = 'account.looked_up') and not exists (select 1 from public.audit_events where action = 'account.looked_up' and after_data::text ilike '%example%'), 'B98: look-ups are audited without the address');
select t.as_claims('00000000-0000-0000-0000-0000000000c1', '{"aal":"aal2"}');
select t.throws($$select public.authorize_evidence_access(t.path('mine'))$$, 'evidence not found', 'B98: a suspended person loses access to the photo too');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.find_account('customer@example.test')$$, '42501', 'B98: a dispatcher cannot look up accounts');
select t.throws($$select public.account_overview('00000000-0000-0000-0000-0000000000c1')$$, '42501', 'B98: or read one by id');
select t.as_user(null);
select t.throws($$select public.find_account('customer@example.test')$$, '42501', 'B98: nor an anonymous caller');
