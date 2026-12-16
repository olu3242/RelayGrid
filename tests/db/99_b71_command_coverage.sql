-- B71: every public command has at least one direct test. These commands were previously exercised only through the UI
-- (E2E) or not at all (traceability matrix). Each asserts the permission and the persistent effect.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

-- delete_customer_address: owner only
select t.as_user('00000000-0000-0000-0000-0000000000c1');
insert into ids select 'addr', public.save_customer_address('{"label":"home","address":"6000 Broadway, San Antonio","postal_code":"78209"}');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.delete_customer_address(t.id('addr'));                    -- not visible to another user: no effect
reset role;
select t.ok((select count(*) = 1 from public.customer_addresses where id = t.id('addr')), 'B71: another user cannot delete a customer''s address');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select public.delete_customer_address(t.id('addr'));
reset role;
select t.ok((select count(*) = 0 from public.customer_addresses where id = t.id('addr')), 'B71: the customer deletes their own address');

-- clear_my_availability: only the courier's own window
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}');
insert into ids select 'avail', public.set_my_availability(now() + interval '1 day', now() + interval '1 day 4 hours');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.upsert_my_courier_profile('{"vehicle_type":"suv","home_lat":29.4120,"home_lng":-98.4940}');
select public.clear_my_availability(t.id('avail'));
reset role;
select t.ok((select count(*) = 1 from public.courier_availability where id = t.id('avail')), 'B71: a courier cannot clear another courier''s availability');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.clear_my_availability(t.id('avail'));
reset role;
select t.ok((select count(*) = 0 from public.courier_availability where id = t.id('avail')), 'B71: the courier clears their own window');

-- revoke_invitation: org owner/admin only; a revoked code cannot be accepted
select t.as_user('00000000-0000-0000-0000-0000000000a1');
create temp table tok (v text); grant all on tok to public;
insert into tok select public.create_invitation('10000000-0000-0000-0000-00000000000a', 'customer@example.test', 'viewer', 7);
insert into ids select 'inv', id from public.invitations where email = 'customer@example.test' and revoked_at is null;
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws(format($$select public.revoke_invitation(%L)$$, t.id('inv')), 'not permitted', 'B71: a dispatcher cannot revoke an invitation');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.revoke_invitation(t.id('inv'));
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws(format($$select public.accept_invitation(%L)$$, (select v from tok)), 'invitation', 'B71: a revoked invitation cannot be accepted');

-- remove_member: an owner removes a member; the last owner can never be removed
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.remove_member('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2');
reset role;
select t.ok((select count(*) = 0 from public.organization_memberships where organization_id = '10000000-0000-0000-0000-00000000000a'
  and user_id = '00000000-0000-0000-0000-0000000000a2'), 'B71: an owner removes a member');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws($$select public.remove_member('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a1')$$, 'owner',
  'B71: the last owner cannot remove themselves');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws($$select public.remove_member('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a1')$$, '',
  'B71: another organization''s owner cannot remove members');

-- revoke_hq_access: a time-limited HQ grant is revoked and stops working
select t.as_user('00000000-0000-0000-0000-0000000000f1');
insert into ids select 'hq', public.request_hq_access('10000000-0000-0000-0000-00000000000a', 'investigating a merchant support case', 30);
select public.revoke_hq_access(t.id('hq'));
reset role;
select t.ok((select revoked_at is not null from public.hq_access_grants where id = t.id('hq')), 'B71: HQ grant revoked');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws(format($$select public.revoke_hq_access(%L)$$, t.id('hq')), '', 'B71: a customer cannot revoke HQ grants');

-- clear_recurring_override: scoped to the schedule's organization
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'rs', public.upsert_recurring_schedule(null, '10000000-0000-0000-0000-00000000000a', 'B71 schedule', t.order_payload('B71-R'),
  array[1,2,3,4,5], '09:00', '12:00', current_date, null, true);
insert into ids select 'ov', public.set_recurring_override('10000000-0000-0000-0000-00000000000a', t.id('rs'), current_date + 7, 'holiday');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.throws(format($$select public.clear_recurring_override(%L)$$, t.id('ov')), '', 'B71: another merchant cannot clear the override');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select public.clear_recurring_override(t.id('ov'));
reset role;
select t.ok((select count(*) = 0 from public.recurring_overrides where id = t.id('ov')), 'B71: the merchant clears its own override');

-- expire_offers: operations or the worker only; returns how many lapsed
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.expire_offers()$$, 'operations only', 'B71: a customer cannot expire offers');
select t.as_service();
select t.ok(public.expire_offers() = 0, 'B71: with no lapsed offers nothing expires');

-- receive_provider_event + resolve_provider_event: an event for an unknown target is recorded, reviewed and resolved once
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws($$select public.receive_provider_event('{}')$$, 'permission denied', 'B71: provider events are service-only');
select t.as_service();
create temp table ev (r jsonb); grant all on ev to public;
insert into ev select public.receive_provider_event('{"id":"evt_b71_1","type":"payment.captured","intent_id":"00000000-0000-4000-8000-0000000b7100","to":"CAPTURED","amount_cents":500}');
select t.ok((select r->>'status' <> 'applied' from ev), 'B71: an event for an unknown intent is not applied');
select t.ok((select public.receive_provider_event('{"id":"evt_b71_1","type":"payment.captured","intent_id":"00000000-0000-4000-8000-0000000b7100","to":"CAPTURED","amount_cents":500}')->>'status' = 'duplicate'),
  'B71: the same event again is a duplicate');
reset role;
create temp table inbox_id (v bigint); grant all on inbox_id to public;
insert into inbox_id select id from public.provider_event_inbox where provider_event_id = 'evt_b71_1' and resolved_at is null;
select t.ok((select count(*) = 1 from inbox_id), 'B71: exactly one review item');
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.resolve_provider_event(%s, 'not mine to resolve')$$, (select v from inbox_id)), '', 'B71: a merchant cannot resolve provider events');
select t.as_user('00000000-0000-0000-0000-0000000000f3');
select t.throws(format($$select public.resolve_provider_event(%s, 'no')$$, (select v from inbox_id)), 'resolution note', 'B71: a note is required');
select public.resolve_provider_event((select v from inbox_id), 'checked with the simulated provider: unknown intent');
select t.throws(format($$select public.resolve_provider_event(%s, 'a second resolution')$$, (select v from inbox_id)), 'no unresolved', 'B71: resolved once');

-- withdraw_screening_consent: own check only
select t.as_user('00000000-0000-0000-0000-0000000000e1');
insert into ids select 'scr', public.request_screening(true, 'screening-consent-v1');
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select t.throws(format($$select public.withdraw_screening_consent(%L)$$, t.id('scr')), 'screening not found', 'B71: a courier cannot withdraw another''s consent');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.withdraw_screening_consent(t.id('scr'));
reset role;
select t.ok((select status = 'WITHDRAWN' from public.screening_checks where id = t.id('scr')), 'B71: consent withdrawn');

-- log_evidence_reconciliation: worker only
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select t.throws($$select public.log_evidence_reconciliation(gen_random_uuid(), '{}')$$, '', 'B71: staff cannot write reconciliation log entries');

-- cancel_route_plan: operations only, unassigned routes only; orders return to ready
reset role;
create function t.ready_order(ref text) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a1');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref), 'idem-' || ref);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',1899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user('00000000-0000-0000-0000-0000000000a1');
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
insert into ids select 'o1', t.ready_order('B71-C1');
insert into ids select 'r1', public.create_route_plan(jsonb_build_object('planned_start', now() + interval '1 hour', 'est_minutes', 30, 'target_courier_pay_cents', 1300,
  'distance_source', 'approximate', 'declared_miles', 6.3, 'plan', '{"explanation":"single order"}'::jsonb,
  'stops', jsonb_build_array(jsonb_build_object('order_id', t.id('o1'), 'kind', 'pickup'), jsonb_build_object('order_id', t.id('o1'), 'kind', 'dropoff'))));
select t.as_user('00000000-0000-0000-0000-0000000000a1');
select t.throws(format($$select public.cancel_route_plan(%L, 'merchant asked')$$, t.id('r1')), 'operations only', 'B71: a merchant cannot cancel routes');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.cancel_route_plan(t.id('r1'), 'merchant asked to hold');
reset role;
select t.ok((select status = 'cancelled' from public.routes where id = t.id('r1')), 'B71: route cancelled');
select t.ok((select status = 'ready_for_pickup' and route_id is null from public.delivery_orders where id = t.id('o1')), 'B71: its order is ready to plan again');

-- set_exception_recommendations: service only; stored on an open exception
select t.as_user('00000000-0000-0000-0000-0000000000a1');
insert into ids select 'ex', public.open_exception('merchant_not_ready', t.id('o1'), 'B71: pickup not ready');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.set_exception_recommendations(%L, '[]')$$, t.id('ex')), 'permission denied', 'B71: staff cannot write agent recommendations directly');
select t.as_service();
select public.set_exception_recommendations(t.id('ex'), '[{"action":"call the merchant","requiresHuman":true}]');
reset role;
select t.ok((select recommended_actions->0->>'action' = 'call the merchant' from public.exceptions where id = t.id('ex')), 'B71: recommendations stored on the open exception');

