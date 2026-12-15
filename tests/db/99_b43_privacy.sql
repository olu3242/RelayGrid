-- B43/B44 data-subject requests: self-service export; reviewed erasure that pseudonymizes and retains legal records.
\ir _helpers.sql
\ir _fixtures.sql
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
create temp table ids (k text primary key, v uuid); grant all on ids to public;
insert into auth.users values ('00000000-0000-0000-0000-0000000000c9', 'erase.me@example.test'), ('00000000-0000-0000-0000-0000000000c8', 'keep.me@example.test');

-- B43 export
select t.as_user('00000000-0000-0000-0000-0000000000c9');
insert into ids values ('o', public.create_customer_order(t.order_payload('PRIV-1'), 'priv-client-0001'));
create temp table ex as select public.my_data_export() d; grant all on ex to public;
select t.ok((select d #>> '{account,email}' = 'erase.me@example.test' from ex), 'B43: export includes the account email');
select t.ok((select jsonb_array_length(d -> 'orders_as_customer') = 1 from ex), 'B43: export includes the person''s own orders with delivery details');
select t.ok((select d ? 'retained_not_exported' from ex), 'B43: export says what is retained and why');
select t.ok((select count(*) = 1 from public.privacy_requests where kind = 'export' and status = 'completed'), 'B43: the export is recorded (as counts, not data)');
select t.ok((select (result ->> 'orders_as_customer')::int = 1 and not result ? 'account_email' from public.privacy_requests where kind = 'export'), 'B43: the record holds counts only');
select t.as_user(null);
select t.throws($$select public.my_data_export()$$, 'permission denied', 'B43: anonymous callers cannot export');

-- B44 erasure: request
select t.as_user('00000000-0000-0000-0000-0000000000c9');
insert into ids values ('r', public.request_erasure('closing my account'));
select t.throws($$select public.request_erasure()$$, 'already open', 'B44: one open erasure request per person');
select t.as_user('00000000-0000-0000-0000-0000000000c8');
insert into ids values ('r8', public.request_erasure(null));
select t.ok((select count(*) = 1 from public.privacy_requests), 'B44: people see only their own requests');
select t.as_user(null);
select public.submit_merchant_interest(jsonb_build_object('business_name', 'Erase Me Gifts', 'contact_name', 'Erin', 'contact_email', 'ERASE.ME@example.test',
  'contact_phone', '+1 210 555 0199', 'consent_to_contact', true, 'message', 'call me'));

-- review
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.privacy_request_queue()), 'B44: merchants cannot see the privacy queue');
select t.throws(format($$select public.decide_erasure(%L, true, 'merchant approving erasure')$$, (select v from ids where k = 'r')), 'owner/admin only', 'B44: only platform owner/admin decide');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.ok((select 'open orders as a customer' = any(blockers) from public.privacy_request_queue() where id = (select v from ids where k = 'r')),
  'B44: the queue shows what blocks an erasure');
select t.throws(format($$select public.decide_erasure(%L, true, 'approved after identity check')$$, (select v from ids where k = 'r')),
  'erasure blocked: open orders as a customer', 'B44: erasure refused while the person has an open order');
select t.throws(format($$select public.decide_erasure(%L, true, 'short')$$, (select v from ids where k = 'r')), 'decision note', 'B44: a decision needs a note');

select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order((select v from ids where k = 'o'), 'cancelled', 'customer closing account');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
create temp table res as select public.decide_erasure((select v from ids where k = 'r'), true, 'approved after identity check by email reply') d; grant all on res to public;
select t.ok((select (d ->> 'customer_orders_pseudonymized')::int = 1 and (d ->> 'crm_leads_pseudonymized')::int = 1 from res), 'B44: orders and CRM leads are pseudonymized');
select t.ok((select d -> 'retained' ? 'ledger lines' from res), 'B44: the result states what is retained');

select t.as_service(null);
select t.ok((select display_name = 'Erased user' and phone is null and account_status = 'erased' from public.profiles where id = '00000000-0000-0000-0000-0000000000c9'),
  'B44: profile pseudonymized and closed');
select t.ok((select recipient_name = 'Erased' and recipient_phone is null and dropoff_address like 'Erased (ZIP %' and dropoff_lat = round(dropoff_lat, 2)
  from public.delivery_orders where id = (select v from ids where k = 'o')), 'B44: delivery address and contact removed; location coarsened to about 1 km');
select t.ok((select count(*) = 1 from public.order_events where order_id = (select v from ids where k = 'o') and to_status = 'cancelled'), 'B44: the order history is retained');
select t.ok((select contact_name is null and contact_phone is null and message is null and contact_email like 'erased-%@erased.invalid'
  from public.merchant_prospects where business_name = 'Erase Me Gifts'), 'B44: CRM lead with the same email pseudonymized');
select t.ok((select count(*) = 3 from public.notification_consents where user_id = '00000000-0000-0000-0000-0000000000c9' and not granted), 'B44: consents revoked on every channel');
select t.ok((select count(*) = 1 from public.audit_events where action = 'privacy.erasure_completed'), 'B44: erasure audited');

select t.as_user('00000000-0000-0000-0000-0000000000c9');
select t.throws($$select public.create_customer_order(t.order_payload('PRIV-2'), 'priv-client-0002')$$, 'active account required', 'B44: an erased account can no longer act');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.set_account_status('00000000-0000-0000-0000-0000000000c9', 'active', 'reactivate please')$$, 'cannot be changed or reactivated',
  'B44: an erased account cannot be reactivated');
select t.throws(format($$select public.decide_erasure(%L, true, 'approve the same request twice')$$, (select v from ids where k = 'r')), 'not found', 'B44: a request is decided once');

-- refusal path, and decided requests are immutable
select public.decide_erasure((select v from ids where k = 'r8'), false, 'identity could not be confirmed by email');
select t.as_service(null);
select t.ok((select status = 'refused' from public.privacy_requests where id = (select v from ids where k = 'r8')), 'B44: a request can be refused with a note');
select t.ok((select account_status = 'active' from public.profiles where id = '00000000-0000-0000-0000-0000000000c8'), 'B44: refusal changes nothing');
select t.throws(format($$update public.privacy_requests set status = 'received', decided_at = null where id = %L$$, (select v from ids where k = 'r8')), 'append-only', 'B44: decided requests cannot be reopened');

-- nobody decides their own request; sole owners must transfer first
select t.as_user('00000000-0000-0000-0000-0000000000f1');
insert into ids values ('rf', public.request_erasure('testing self-decision'));
select t.throws(format($$select public.decide_erasure(%L, true, 'approving my own erasure')$$, (select v from ids where k = 'rf')), 'your own', 'B44: nobody decides their own erasure');
select t.ok((select 'sole owner of an organization (transfer ownership first)' = any(blockers) from public.privacy_request_queue() where id = (select v from ids where k = 'rf')),
  'B44: a sole owner is told to transfer ownership first');
