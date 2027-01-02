-- B106-B115: margin privacy, switches, recipient updates, alert messages, automatic dispatch limits, test payments, payouts, screening.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
-- every row a signed-in person can read anywhere in public, as text, searched for the numbers only staff may see
create function t.leaks(p_words text[]) returns text[] language plpgsql as $$
declare c record; w text; hit boolean; out text[] := '{}';
begin
  for c in select table_name, column_name from information_schema.columns join information_schema.tables using (table_schema, table_name)
            where table_schema = 'public' and table_type = 'BASE TABLE' and has_column_privilege(current_user, format('public.%I', table_name), column_name, 'select') loop
    foreach w in array p_words loop
      if c.column_name = w then execute format('select exists (select 1 from public.%I where %I is not null)', c.table_name, c.column_name) into hit;
      else execute format('select exists (select 1 from public.%I where %I::text like %L)', c.table_name, c.column_name, '%"' || w || '"%') into hit; end if;
      if hit then out := out || format('%s.%s(%s)', c.table_name, c.column_name, w); end if;
    end loop;
  end loop;
  return out;
end $$;
grant execute on all functions in schema t to public;

-- ---------------------------------------------------------------- B106
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'o', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B106'), 'b106-key-0001');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids select 'c', public.create_customer_order(t.order_payload(null), 'b106-key-0002');
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into public.order_quotes (order_id, organization_id, price_cents, courier_pay_cents, variable_costs_cents, contribution_cents, pricing_version, compensation_version, inputs, breakdown, distance_source, economically_viable, valid_until)
  select o.id, o.organization_id, 1500, 1000, 200, 300, 'v', 'v', '{}', '{"contribution_cents": 300}', 'approximate', true, now() + interval '1 hour' from public.delivery_orders o;
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok((select count(*) = 0 from public.order_quotes), 'B106: a merchant cannot read what the courier gets or what RelayGrid keeps');
select t.ok(t.leaks(array['contribution_cents','courier_pay_cents','variable_costs_cents','route_contribution_cents','target_courier_pay_cents','economic_detail']) = '{}', 'B106: nor find it in any other table');
select t.throws('select * from public.route_margins()', 'operations only', 'B106: nor ask for it');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.ok((select count(*) = 1 from public.delivery_orders) and (select count(*) = 0 from public.order_quotes) and t.leaks(array['contribution_cents','courier_pay_cents','variable_costs_cents']) = '{}', 'B106: nor can a customer, about their own order');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select count(*) = 1 from public.order_quotes), 'B106: operations still can, for orders they may open');
select t.as_user('00000000-0000-0000-0000-0000000000e1'); select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.41,"home_lng":-98.49}');
select t.as_user('00000000-0000-0000-0000-0000000000e2'); select public.upsert_my_courier_profile('{"vehicle_type":"suv","home_lat":29.41,"home_lng":-98.49}');
select t.as_service();
insert into public.routes (territory_id, status, planned_start, est_minutes, total_miles, revenue_cents, target_courier_pay_cents, variable_costs_cents, courier_user_id, economic_detail, distance_source)
  values ('20000000-0000-0000-0000-000000000001', 'assigned', now(), 45, 6, 1500, 1200, 90, '00000000-0000-0000-0000-0000000000e1', '{"route_contribution_cents": 210, "reasons": ["thin"]}', 'approximate') returning id \gset r_
insert into public.route_offers (route_id, courier_user_id, guaranteed_pay_cents, economics, disclosure, expires_at)
  values (:'r_id', '00000000-0000-0000-0000-0000000000e1', 1200, '{"metrics": {"route_contribution_cents": 210}, "breakdown": {"loaded_miles": 6, "secret": 1}, "measures": {"binding": "x"}}', '{"guaranteed_pay_cents": 1200}', now() + interval '10 minutes');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) = 1 from public.routes) and (select count(*) = 1 from public.route_offers), 'B106: a courier still sees their own route and offer');
select t.ok(t.leaks(array['revenue_cents','contribution_cents','variable_costs_cents','route_contribution_cents','route_revenue_cents','economic_detail','economics']) = '{}', 'B106: without what RelayGrid earns on it');
select t.throws('select revenue_cents from public.routes', 'permission denied', 'B106: the column itself is refused');
select t.ok((select economics = '{"breakdown": {"loaded_miles": 6, "pickup_travel_miles": null, "between_stops_empty_miles": null, "attributable_return_miles": null, "merchant_wait_minutes": null, "delivery_service_minutes": null, "courier_expenses_cents": null}, "measures": {"binding": "x", "est_net_per_engaged_hour_cents": null, "est_net_per_working_hour_incl_attributable_return_cents": null}}'
  from public.my_offer_breakdowns()), 'B106: their own costs and net are named one by one');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) = 0 from public.my_offer_breakdowns()), 'B106: nobody sees another courier''s offer');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.ok((select contribution_cents = 210 and reasons = '{thin}' from public.route_margins() where route_id = :'r_id'), 'B106: staff read the margin through one function');

-- ---------------------------------------------------------------- switches
select t.ok((select bool_and(v::text = 'false') from jsonb_each(public.control_status()->'on') x(k, v)) and (select count(*) = 28 from jsonb_object_keys(public.control_status()->'on')), 'switches: all twenty-eight are off after the migration');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws('select public.control_status()', 'operations only', 'switches: a merchant cannot read them');
select t.ok(public.features_on() = '{"customer_updates": false, "card_payments_test": false, "screening_test": false, "payouts_test": false, "delivery_promise": false, "merchant_api": false, "merchant_webhooks": false, "time_pricing": false, "live_progress": false, "pickup_readiness": false, "pickup_photo": false, "label_scan": false, "report_feed": false, "ai_assistant": false, "ai_intake": false, "ai_drafts": false, "ai_photo_check": false, "ai_agents": false}', 'switches: screens learn only on or off');
select t.throws($$select public.set_switch('customer_updates', false, 'merchant tries')$$, 'owner/admin only', 'switches: nor change them');
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.set_switch('automatic_dispatch', true, 'dispatcher tries')$$, 'owner/admin only', 'switches: a dispatcher cannot start anything');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal1"}');
select t.throws($$select public.set_switch('automatic_dispatch', true, 'no second factor')$$, 'multi-factor', 'switches: starting needs two-factor verification');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select t.throws($$select public.set_switch('automatic_dispatch', true, ' ')$$, 'short reason', 'switches: and a reason');
select t.throws($$select public.set_switch('payments_mode', true, 'not a switch')$$, 'unknown switch', 'switches: nothing else can be changed this way');
select public.set_switch('automatic_dispatch', true, 'pilot trial');
select t.ok((public.control_status()->'on'->>'automatic_dispatch')::boolean, 'switches: the owner starts it');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.set_switch('automatic_dispatch', false, 'too many offers');
select t.ok(not (public.control_status()->'on'->>'automatic_dispatch')::boolean, 'switches: a dispatcher stops it at once');
reset role;
select t.ok((select count(*) = 2 from public.audit_events where action = 'switch.changed' and entity_id = 'automatic_dispatch'), 'switches: both changes are audited');

-- ---------------------------------------------------------------- B107
select t.as_service();
select t.ok(public.queue_recipient_updates(t.id('o'), 'confirmed', '1') = 0, 'B107: nothing is queued while the switch is off');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_switch('customer_updates', true, 'provider connected');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.set_recipient_contact(t.id('o'), 'rosa@example.test', true, false)$$, 'agreed', 'B107: needs the recipient''s agreement');
select t.throws($$select public.set_recipient_contact(t.id('o'), 'rosa', false, true)$$, 'valid email', 'B107: and a real address');
select public.set_recipient_contact(t.id('o'), ' Rosa@Example.test', true, true);
select t.ok((select email = 'rosa@example.test' and sms from public.recipient_contacts), 'B107: recorded for the order');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.recipient_contacts), 'B107: another merchant does not see it');
select t.throws($$select public.set_recipient_contact(t.id('o'), 'x@example.test', false, true)$$, 'not permitted', 'B107: nor change it');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) = 0 from public.recipient_contacts), 'B107: nor does a courier');
select t.throws($$select public.claim_outbound()$$, 'permission denied', 'B107: signed-in people cannot take messages');
select t.as_service();
select t.ok(public.queue_recipient_updates(t.id('o'), 'confirmed', '1') = 2 and public.queue_recipient_updates(t.id('o'), 'confirmed', '1') = 0, 'B107: one email and one text per event, however often it is handled');
select t.ok(public.queue_recipient_updates(t.id('o'), 'in_transit', '2') = 0, 'B107: steps nobody needs to hear about stay quiet');
create temp table c1 as select x from jsonb_array_elements(public.claim_outbound()) x;
select t.ok((select x->>'to' = 'rosa@example.test' and x->>'merchant' = 'Alamo Florist' and public.get_tracking(x->>'token')->>'merchant' = 'Alamo Florist' from c1 where x->>'channel' = 'email'), 'B107: claimed with the address and a tracking link that works');
select t.ok((select count(*) from c1 where x->>'channel' = 'sms') = case when (now() at time zone 'America/Chicago')::time between '08:00' and '21:00' then 1 else 0 end
  and not exists (select 1 from public.outbound_messages where channel = 'sms' and status = 'queued' and (next_attempt_at at time zone 'America/Chicago')::time <> '08:00'), 'B107: a text at night waits until eight');
select t.ok(jsonb_array_length(public.claim_outbound()) = 0, 'B107: a claimed message is not claimed twice');
select t.ok(public.finish_outbound((select (x->>'id')::uuid from c1 where x->>'channel' = 'email'), false, 'resend', null, 'busy', true) = 'queued', 'B107: a passing failure is tried again');
update public.outbound_messages set status = 'sending', claimed_at = now() - interval '11 minutes', next_attempt_at = now();
select t.ok((select array_agg(x->>'channel') = '{email}' from jsonb_array_elements(public.claim_outbound()) x), 'B107: after a crash an email is sent again, a text is not');
select t.ok((select status = 'failed' from public.outbound_messages where channel = 'sms'),
  'B107: after a crash an email is sent again, a text is not');
select public.finish_outbound((select id from public.outbound_messages where channel = 'email'), true, 'resend', 'm_1', null, false);
select t.ok((select status = 'sent' and provider_ref = 'm_1' from public.outbound_messages where channel = 'email'), 'B107: sent is recorded');
-- a new number was never agreed to
update public.delivery_orders set recipient_phone = '(210) 555-0142' where id = t.id('o');
select t.ok((select sms from public.recipient_contacts), 'B107: the same number written differently keeps the agreement');
update public.delivery_orders set recipient_phone = '+1 210 555 0199' where id = t.id('o');
select t.ok((select not sms and email is not null from public.recipient_contacts), 'B107: a new number does not inherit it');
-- the recipient stops
select public.queue_recipient_updates(t.id('o'), 'picked_up', '3');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table tok as select public.create_tracking_link(t.id('o'), 72) v; grant select on tok to public;
select t.as_user(null);
select t.ok((public.get_tracking((select v from tok))->>'updates_on')::boolean, 'B107: the tracking page knows updates are on');
select public.stop_recipient_updates((select v from tok));
select t.throws($$select public.stop_recipient_updates(repeat('0', 48))$$, 'invalid', 'B107: only with a real link');
select t.ok(not (public.get_tracking((select v from tok))->>'updates_on')::boolean, 'B107: and then off');
select t.as_service();
select t.ok(jsonb_array_length(public.claim_outbound()) = 0, 'B107: what was waiting is cancelled');
select t.ok((select bool_or(status = 'cancelled') from public.outbound_messages where template = 'picked_up'), 'B107: what was waiting is cancelled');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
insert into ids select 'o2', public.create_order('10000000-0000-0000-0000-00000000000b', t.order_payload('B107'), 'b107-key-0002');
select t.throws($$select public.set_recipient_contact(t.id('o2'), 'rosa@example.test', false, true)$$, 'asked not to', 'B107: no merchant can write to that address again');
select public.set_recipient_contact(t.id('o2'), 'ana@example.test', false, true);
select t.as_service();
update public.delivery_orders set recipient_name = 'Erased' where id = t.id('o2');
select t.ok(not exists (select 1 from public.recipient_contacts where order_id = t.id('o2')), 'B107: erasing an order erases the address');
-- ids and times are generated and contain 555 now and then; everything else in the row is searched
create function t.log_has_address(m public.outbound_messages) returns boolean language sql as $$
  select regexp_replace((to_jsonb(m) - array['created_at','sent_at','claimed_at','next_attempt_at'])::text, '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', '', 'g') ~* 'example\.test|555' $$;
select t.ok((select not t.log_has_address(m) and t.log_has_address(jsonb_populate_record(m, '{"error": "no route to +12105550101"}')) and t.log_has_address(jsonb_populate_record(m, '{"provider_ref": "rosa@example.test"}'))
  and not t.log_has_address(jsonb_populate_record(m, '{"id": "55555555-5555-4555-8555-555555555555", "created_at": "2027-01-02T00:00:00.555555Z"}')) from public.outbound_messages m limit 1), 'B107: the search finds an address and ignores ids and times');
select t.ok(not exists (select 1 from public.outbound_messages m where t.log_has_address(m)), 'B107: the message log never holds an address');

-- ---------------------------------------------------------------- B108
insert into public.ops_alerts (rule, severity, summary) values ('dead_letters', 'critical', 'queue is stuck') returning id \gset a_
select t.ok(public.queue_alert_messages() = 0, 'B108: silent while off');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_switch('alert_messages', true, 'provider connected');
select t.ok(public.queue_test_message() = 0, 'B108: nobody to tell yet');
select t.throws($$select public.set_alert_contact('a@b.test', '12')$$, 'valid phone', 'B108: a wrong number is refused');
select public.set_alert_contact('founder@example.test', '');
select t.ok(public.queue_test_message() = 1 and public.queue_test_message() = 0, 'B108: one test a minute');
select t.as_service();
select t.ok(public.queue_alert_messages() = 1 and public.queue_alert_messages() = 0, 'B108: one message per alert');
update public.outbound_messages set created_at = now() - interval '61 minutes' where kind = 'alert';
select t.ok(public.queue_alert_messages() = 1 and public.queue_alert_messages() = 0, 'B108: and one reminder after an hour');
select t.ok((select count(*) = 3 and bool_and(x->>'to' = 'founder@example.test') from jsonb_array_elements(public.claim_outbound()) x where x->>'kind' <> 'recipient_update'), 'B108: to the on-call contact');

-- ---------------------------------------------------------------- B110
select t.as_service();
select t.ok(public.auto_dispatch_check() = 'it is switched off', 'B110: no automatic offer while off');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_switch('automatic_dispatch', true, 'pilot trial');
select t.throws($$select public.set_dispatch_limits('{"from":"20:00","until":"07:00","max_offers_per_hour":5,"max_open_offers":5,"max_pay_cents":5000}', 'night shift')$$, 'before the end', 'B110: limits must make sense');
select t.throws($$select public.set_dispatch_limits('{"from":"07:00","until":"20:00","max_offers_per_hour":5,"max_open_offers":5,"max_pay_cents":900000}', 'too much')$$, 'out of range', 'B110: and stay in range');
select public.set_dispatch_limits('{"from":"00:00","until":"23:59","max_offers_per_hour":3,"max_open_offers":2,"max_pay_cents":2000}', 'small trial');
select t.as_service();
select t.ok(public.auto_dispatch_check() like 'a critical alert is open%', 'B110: stops while a critical alert is open');
update public.ops_alerts set status = 'resolved', resolved_at = now() where id = :'a_id';
select t.ok(public.auto_dispatch_check(2000) is null, 'B110: inside the limits it may offer');
select t.ok(public.auto_dispatch_check(2001) like '%a person must offer it', 'B110: more pay needs a person');
insert into public.route_offers (route_id, courier_user_id, guaranteed_pay_cents, economics, disclosure, expires_at) values (:'r_id', '00000000-0000-0000-0000-0000000000e2', 1200, '{}', '{}', now() + interval '10 minutes');
select t.ok(public.auto_dispatch_check() like '2 offers are already open%', 'B110: not more open offers than allowed');
update public.route_offers set status = 'expired';
insert into public.route_offers (route_id, courier_user_id, guaranteed_pay_cents, economics, disclosure, expires_at, status) values (:'r_id', '00000000-0000-0000-0000-0000000000e2', 1200, '{}', '{}', now(), 'expired');
select t.ok(public.auto_dispatch_check() like '3 automatic offers in the last hour%', 'B110: nor more in an hour');
update public.route_offers set created_by = '00000000-0000-0000-0000-0000000000f2';
select t.ok(public.auto_dispatch_check() is null, 'B110: offers made by a person do not count');
select t.ok(public.replan_waiting_orders() = 0, 'B110: nothing waits, nothing is planned');

-- ---------------------------------------------------------------- B111
select app_private.post_entry('b111-rev', 'revenue_recognition', null, 'delivery', jsonb_build_array(jsonb_build_object('account','1100','amount_cents',2500,'organization_id','10000000-0000-0000-0000-00000000000a'), jsonb_build_object('account','4000','amount_cents',-2500)));
select t.as_claims('00000000-0000-0000-0000-0000000000f3', '{"aal":"aal2"}');
insert into ids select 'inv', public.issue_merchant_invoice('10000000-0000-0000-0000-00000000000a', current_date - 1, current_date + 1, 15);
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.begin_invoice_payment(t.id('inv'))$$, 'not available', 'B111: no card payment while off');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_switch('card_payments_test', true, 'test account connected'); select public.set_switch('payouts_test', true, 'test account connected'); select public.set_switch('screening_test', true, 'test account connected');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws($$select public.begin_invoice_payment(t.id('inv'))$$, 'not found', 'B111: another merchant cannot pay or probe it');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select public.begin_invoice_payment(t.id('inv'))$$, 'not found', 'B111: nor a dispatcher of the same merchant');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'pay', (public.begin_invoice_payment(t.id('inv'))->>'id')::uuid;
select t.ok((public.begin_invoice_payment(t.id('inv'))->>'id')::uuid = t.id('pay') and (select amount_cents = 2500 from public.invoice_payments), 'B111: a second click continues the same payment, for what is owed');
select t.throws($$select public.receive_test_event('{}')$$, 'permission denied', 'B111: a person cannot report a payment');
select t.as_service();
select public.attach_invoice_session(t.id('pay'), 'cs_1');
create function t.ev(id text, kind text, extra jsonb) returns jsonb language sql as $$ select public.receive_test_event(jsonb_build_object('provider', 'stripe_test', 'id', id, 'kind', kind, 'target', t.id('pay'), 'currency', 'usd') || extra) $$;
select t.ok(t.ev('evt_r0', 'invoice_refunded', '{"amount_cents": 500}')->>'status' = 'retry', 'B111: a refund before its payment is asked for again later');
select t.ok(not exists (select 1 from public.provider_event_inbox where provider_event_id = 'evt_r0'), 'B111: a refund before its payment is asked for again later');
select t.ok(t.ev('evt_bad', 'invoice_paid', '{"amount_cents": 1, "ref": "cs_1"}')->>'status' = 'mismatch', 'B111: a wrong amount pays nothing and waits for a person');
select t.ok((select status = 'open' from public.invoice_payments), 'B111: a wrong amount pays nothing and waits for a person');
select t.ok(t.ev('evt_cur', 'invoice_paid', '{"amount_cents": 2500, "ref": "cs_1", "currency": "eur"}')->>'status' = 'mismatch', 'B111: nor another currency');
select t.ok(t.ev('evt_1', 'invoice_paid', '{"amount_cents": 2500, "ref": "cs_1", "payment_ref": "pi_1"}')->>'status' = 'applied' and t.ev('evt_1', 'invoice_paid', '{"amount_cents": 2500, "ref": "cs_1"}')->>'status' = 'duplicate', 'B111: paid once, however often it is told');
select t.ok((select aging_bucket = 'paid' and collected_cents = 2500 and outstanding_cents = 0 from public.merchant_receivables), 'B111: the invoice is paid');
select t.ok((select sum(l.amount_cents) = 0 and bool_and(e.simulated) from public.journal_lines l join public.journal_entries e on e.id = l.entry_id where e.invoice_id = t.id('inv')), 'B111: the ledger balances and says it was a test');
select t.ok(t.ev('evt_r1', 'invoice_refunded', '{"amount_cents": 500}')->>'status' = 'applied' and t.ev('evt_r2', 'invoice_refunded', '{"amount_cents": 800}')->>'status' = 'applied', 'B111: refunds are totals: 5.00 then 8.00 leaves 8.00 owed');
select t.ok((select outstanding_cents = 800 from public.merchant_receivables), 'B111: refunds are totals: 5.00 then 8.00 leaves 8.00 owed');
select t.ok(public.receive_test_event('{"provider":"stripe_test","id":"evt_d","kind":"invoice_disputed","payment_ref":"pi_1"}')->>'status' = 'mismatch', 'B111: a dispute is given to a person');
select t.ok(public.receive_test_event('{"provider":"stripe_test","id":"evt_dx","kind":"invoice_disputed","payment_ref":"pi_other"}')->>'status' = 'ignored', 'B111: someone else''s dispute is not ours');
select t.throws($$select public.receive_test_event('{"provider":"stripe","id":"evt_live","kind":"invoice_paid"}')$$, 'unknown provider', 'B111: only the test provider exists');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'pay2', (public.begin_invoice_payment(t.id('inv'))->>'id')::uuid;
select t.ok(t.id('pay2') <> t.id('pay') and (select amount_cents = 800 from public.invoice_payments where id = t.id('pay2')), 'B111: what is owed again can be paid again');

-- ---------------------------------------------------------------- B112
select t.as_user('00000000-0000-0000-0000-0000000000e1');
insert into ids select 'scr', public.request_screening(true, 'screening-consent-v1');
select t.as_service();
select public.attach_screening(t.id('scr'), 'cand_1');
select t.ok(public.receive_test_event('{"provider":"checkr_test","id":"rep_x","kind":"screening","ref":"cand_other","result":"clear"}')->>'status' = 'ignored', 'B112: an unknown applicant changes nothing');
select t.ok(public.receive_test_event('{"provider":"checkr_test","id":"rep_1","kind":"screening","ref":"cand_1","result":"clear"}')->>'status' = 'applied', 'B112: a test result is stored as a test result');
select t.ok((select status = 'TEST_CLEAR' and result_note like '%not a real%' from public.screening_checks), 'B112: a test result is stored as a test result');
select t.ok(app_private.courier_screening_ok('00000000-0000-0000-0000-0000000000e1'), 'B112: it lets a test payout through');
select t.ok(cardinality(app_private.courier_ineligibility('00000000-0000-0000-0000-0000000000e1', now())) > 0, 'B112: but makes nobody eligible for work');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.set_switch('payouts_test', false, 'checking the guard');
select t.as_service();
select t.ok(not app_private.courier_screening_ok('00000000-0000-0000-0000-0000000000e1'), 'B112: and not while test payouts are off');
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_switch('payouts_test', true, 'guard checked');
select t.as_service();
insert into public.payout_instructions (courier_user_id, amount_cents, provider, status, idempotency_key, approved_by, approved_at) values ('00000000-0000-0000-0000-0000000000e1', 1200, 'simulated', 'APPROVED', 'b112-1', '00000000-0000-0000-0000-0000000000f3', now()) returning id \gset p_
select t.ok(public.save_payout_account('00000000-0000-0000-0000-0000000000e1', 'acct_1') = 'acct_1' and public.save_payout_account('00000000-0000-0000-0000-0000000000e1', 'acct_2') = 'acct_1', 'B112: one payout account per courier');
select t.ok((select count(*) = 0 from public.due_test_payouts()), 'B112: nothing is sent before the provider has accepted the courier');
select public.receive_test_event('{"provider":"stripe_test","id":"evt_a","kind":"payout_account","ref":"acct_1","ready":true}');
select t.ok((select amount_cents = 1200 and account_ref = 'acct_1' and attempt = 0 from public.due_test_payouts()), 'B112: then the approved payout is due');
select t.ok(public.receive_test_event(jsonb_build_object('provider','stripe_test','id','evt_t1','kind','payout_paid','target', :'p_id','ref','tr_1','amount_cents',1200))->>'status' = 'retry', 'B112: news that overtakes our own record is asked for again');
select t.ok(public.record_test_payout(:'p_id', 'tr_1', null, 0) = 'SUBMITTED' and public.record_test_payout(:'p_id', 'tr_1', null, 0) = 'SUBMITTED', 'B112: sent once');
select t.ok(public.receive_test_event(jsonb_build_object('provider','stripe_test','id','evt_t1','kind','payout_paid','target', :'p_id','ref','tr_1','amount_cents',1200))->>'status' = 'applied', 'B112: and paid when the provider says so');
select t.ok((select status = 'PAID' from public.payout_instructions where id = :'p_id'), 'B112: and paid when the provider says so');
select t.ok(public.receive_test_event(jsonb_build_object('provider','stripe_test','id','evt_t2','kind','payout_reversed','target', :'p_id','ref','tr_1','amount_cents',1200))->>'status' = 'mismatch', 'B112: a payout taken back goes to a person');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.ok((select count(*) = 0 from public.courier_payout_accounts), 'B112: nobody sees another courier''s account');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.withdraw_screening_consent(t.id('scr'));
select t.ok((select status = 'WITHDRAWN' from public.screening_checks), 'B112: consent can be withdrawn after a test result');
