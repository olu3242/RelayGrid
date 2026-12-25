-- B86-B95: recurring pricing, expired quotes, address book, recipient notes, PINs.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid, t text); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
create function t.tx(k text) returns text language sql as $$ select t from ids where k = $1 $$;
create function t.st(k text) returns text language sql as $$ select status from public.delivery_orders where id = t.id($1) $$;
grant execute on all functions in schema t to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';

-- ---------------------------------------------------------------- B87
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'sched', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'Morning run', t.order_payload(null),
  array[0,1,2,3,4,5,6], '09:00', '12:00', current_date, null, true);
select t.as_service();
select public.generate_due_recurring_orders();
insert into ids select 'rec', order_id from public.recurring_generation_log where schedule_id = t.id('sched') and outcome = 'created' limit 1;
select t.ok(t.st('rec') = 'draft', 'B87: generation creates a draft');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select * from public.claim_recurring_pricing(5)$$, '42501', 'B87: only the worker claims');
select t.throws($$select public.record_recurring_pricing(t.id('rec'), null)$$, '42501', 'B87: only the worker records');
select t.as_service();
select t.ok((select count(*) = 1 from public.claim_recurring_pricing(5) c where c.order_id = t.id('rec') and c.actor = '00000000-0000-0000-0000-0000000000a1'), 'B87: a due draft is claimed for its owner');
select t.ok((select count(*) = 0 from public.claim_recurring_pricing(5)), 'B87: a claimed order is not handed to a second worker');
select t.ok(public.record_recurring_pricing(t.id('rec'), 'address not found') = 'pending', 'B87: the first failure is retried');
select t.ok((select count(*) = 0 from public.notifications where order_id = t.id('rec')), 'B87: a retry is not announced');
update public.recurring_generation_log set pricing_next_at = now() where order_id = t.id('rec'); select count(*) from public.claim_recurring_pricing(5);
update public.recurring_generation_log set pricing_next_at = now() where order_id = t.id('rec'); select count(*) from public.claim_recurring_pricing(5);
select t.ok(public.record_recurring_pricing(t.id('rec'), 'address not found') = 'attention', 'B87: the third failure asks the merchant');
select t.ok((select body like '%address not found%' and recipient_user_id = '00000000-0000-0000-0000-0000000000a1' from public.notifications where order_id = t.id('rec')), 'B87: the merchant is told why');
select t.ok(public.record_recurring_pricing(t.id('rec'), 'again') = 'done' and (select count(*) = 1 from public.notifications where order_id = t.id('rec')), 'B87: told once');

-- ---------------------------------------------------------------- B89
create function t.quote(o uuid) returns void language plpgsql as $$
declare v int := (select version from public.delivery_orders where id = o); p int := t.floor_pay(o, 900);
begin
  perform public.record_quote(o, v, jsonb_build_object('pricing_version', (public.active_policy('merchant_pricing')).version, 'compensation_version', (public.active_policy('courier_compensation')).version,
    'inputs', '{}'::jsonb, 'breakdown', jsonb_build_object('metrics', t.quote_metrics(o)), 'price_cents', p + 700, 'courier_pay_cents', p, 'variable_costs_cents', 100,
    'contribution_cents', 600, 'distance_source', 'approximate', 'economically_viable', true));
end $$;
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'o1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B89-1') || '{"proof_policy":{"photo":true,"signature":false,"pin":true}}', 'b89-order-1');
select t.as_service(); select t.quote(t.id('o1'));
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok(not public.reopen_expired_quote(t.id('o1')) and t.st('o1') = 'quoted', 'B89: a valid quote stands');
select t.as_service(); alter table public.order_quotes disable trigger user; update public.order_quotes set valid_until = now() - interval '1 minute' where order_id = t.id('o1'); alter table public.order_quotes enable trigger user;
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws($$select public.reopen_expired_quote(t.id('o1'))$$, 'P0002', 'B89: another merchant cannot reopen it');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.transition_order(t.id('o1'), 'confirmed')$$, 'quote expired', 'B89: an expired quote still cannot be confirmed');
select t.ok(public.reopen_expired_quote(t.id('o1')) and t.st('o1') = 'draft', 'B89: an expired quote goes back to draft');
select t.ok((select quoted_price_cents is null and current_quote_id is null from public.delivery_orders where id = t.id('o1')), 'B89: the old price is gone');
select t.as_service(); select t.quote(t.id('o1'));
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.transition_order(t.id('o1'), 'confirmed');
select t.ok(not public.reopen_expired_quote(t.id('o1')) and t.st('o1') = 'confirmed', 'B89: a booked order is never reopened');

-- ---------------------------------------------------------------- B90
insert into ids select 'loc', public.save_organization_location('10000000-0000-0000-0000-00000000000a', '{"label":"Shop","address":"1100 S Alamo St","postal_code":"78210"}');
select t.ok(public.save_organization_location('10000000-0000-0000-0000-00000000000a', '{"label":" shop ","address":"1200 S Alamo St","postal_code":"78210","instructions":"back door"}') = t.id('loc'), 'B90: the same label is replaced');
select t.ok((select address = '1200 S Alamo St' and instructions = 'back door' from public.organization_locations), 'B90: with the new details');
select t.throws($$select public.save_organization_location('10000000-0000-0000-0000-00000000000b', '{"label":"X","address":"1 Main St","postal_code":"78210"}')$$, '42501', 'B90: not in another organization');
select t.throws($$insert into public.organization_locations (organization_id, label, address, postal_code) values ('10000000-0000-0000-0000-00000000000a','Y','1 Main St','78210')$$, '42501', 'B90: no direct writes');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.organization_locations), 'B90: other merchants cannot read it');
select t.throws($$select public.delete_organization_location(t.id('loc'))$$, 'P0002', 'B90: or delete it');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.delete_organization_location(t.id('loc'));
select t.ok((select count(*) = 0 from public.organization_locations), 'B90: deleted by its owner');

-- ---------------------------------------------------------------- B91
insert into ids (k, t) select 'track', public.create_tracking_link(t.id('o1'), 72);
select t.as_user(null);
select t.ok((public.get_tracking(t.tx('track'))->>'note_open')::boolean and not (public.get_tracking(t.tx('track'))->>'note_left')::boolean, 'B91: a booked delivery takes a note');
select public.submit_recipient_note(t.tx('track'), ' Gate code 4411 ');
select t.ok((public.get_tracking(t.tx('track'))->>'note_left')::boolean and public.get_tracking(t.tx('track'))::text not like '%4411%', 'B91: the note is never shown back through the link');
select t.throws($$select public.submit_recipient_note(repeat('0', 48), 'hello there')$$, 'invalid or expired', 'B91: no link, no note');
select t.throws($$select public.submit_recipient_note(t.tx('track'), repeat('x', 301))$$, '22023', 'B91: length limit');
reset role;
select t.ok((select recipient_note = 'Gate code 4411' from public.delivery_orders where id = t.id('o1')), 'B91: stored for the courier');
select t.ok((select count(*) = 1 from public.audit_events where action = 'order.recipient_note' and coalesce(after_data::text, '') not like '%4411%'), 'B91: audited without the text');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.ok(public.issue_delivery_pin(t.id('o1')) ~ '^[0-9]{4}$', 'B91: a PIN is four digits');
select t.ok(public.revoke_tracking_links(t.id('o1')) = 1, 'B91: the merchant turns the link off');
select t.as_user(null);
select t.throws($$select public.submit_recipient_note(t.tx('track'), 'still there?')$$, 'invalid or expired', 'B91: a revoked link takes no note');
reset role;
update public.delivery_orders set recipient_name = 'Erased' where id = t.id('o1');
select t.ok((select recipient_note is null from public.delivery_orders where id = t.id('o1')), 'B91: erasure removes the note');
