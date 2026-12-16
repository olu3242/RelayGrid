-- B74: courier true economics (working-hour floor incl. attributable return) and WF15 cancellation compensation.
\ir _helpers.sql
\ir _fixtures.sql
create temp table ids (k text primary key, v uuid); grant all on ids to public;
create function t.id(k text) returns uuid language sql as $$ select v from ids where k = $1 $$;
grant execute on function t.id(text) to public;
update app_private.settings set value = 'false' where key = 'enforce_mfa_for_privileged';
update app_private.settings set value = 'true' where key = 'allow_synthetic_verification';

create function t.ready_order(ref text) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  v := public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload(ref), 'idem-' || ref);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.record_quote(v, (select version from public.delivery_orders where id = v), jsonb_build_object(
    'pricing_version',(public.active_policy('merchant_pricing')).version,'compensation_version',(public.active_policy('courier_compensation')).version,'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(v)),
    'price_cents',2899,'courier_pay_cents',t.floor_pay(v,1300),'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true));
  perform t.as_user('00000000-0000-0000-0000-0000000000a2');
  perform public.transition_order(v, 'confirmed'); perform public.transition_order(v, 'ready_for_pickup');
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.plan(orders uuid[], start_in interval) returns uuid language sql as $$
  select public.create_route_plan(jsonb_build_object('planned_start', now() + start_in, 'est_minutes', 30, 'target_courier_pay_cents', 1300,
    'distance_source', 'approximate', 'stops',
    (select jsonb_agg(x order by k, n) from (
       select 1 k, n, jsonb_build_object('order_id', o, 'kind', 'pickup') x from unnest(orders) with ordinality u(o, n)
       union all select 2, n, jsonb_build_object('order_id', o, 'kind', 'dropoff') from unnest(orders) with ordinality u(o, n)) s)))
$$;
-- offer at the floor-safe pay and accept as the courier; returns the accepted offer
create function t.assign(r uuid, c uuid) returns uuid language plpgsql as $$
declare v uuid;
begin
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  perform public.revalidate_route_economics(r, t.offer_pay(r, c));
  v := public.create_route_offer(r, c, t.offer_pay(r, c));
  perform t.as_user(c);
  perform public.accept_offer(v);
  perform t.as_service('00000000-0000-0000-0000-0000000000f2');
  return v;
end $$;
create function t.econ(r uuid, c uuid, pay int) returns jsonb language sql stable security definer as $$ select app_private.offer_economics(r, c, pay) $$;
grant execute on function t.econ(uuid, uuid, int), t.assign(uuid, uuid), t.plan(uuid[], interval) to public;
create function t.comp(k text) returns public.courier_cancellation_compensation language sql stable security definer as $$
  select * from public.courier_cancellation_compensation where assessment_key like k || '%' $$;
grant execute on function t.comp(text) to public;

select t.as_user(u), public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936,"service_radius_miles":12}')
  from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.set_courier_verification(u, 'verified','verified','2027-12-31','synthetic') from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select public.set_courier_status(u, 'active', 'onboarding complete') from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;
select t.as_user(u), public.set_my_availability(now() - interval '1 hour', now() + interval '10 hours')
  from unnest(array['00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000e2']::uuid[]) u;

------------------------------------------------------------------------------------------------------------------------
-- 1. Policy: v3 active and binding, every v2 floor kept
------------------------------------------------------------------------------------------------------------------------
reset role;
select t.ok((select status = 'draft' and not binding from public.pricing_policies where version = 'pilot-courier-comp-v3')
            and (public.active_policy('courier_compensation')).version = 'pilot-courier-comp-v2', 'B74: v3 ships as a draft; v2 stays active until D-047');
select t.as_user('00000000-0000-0000-0000-0000000000c1');
select t.throws($$select public.activate_pricing_policy((select id from public.pricing_policies where version = 'pilot-courier-comp-v3'))$$, 'platform staff only',
  'B74: only platform staff can activate the courier policy');
select t.as_user('00000000-0000-0000-0000-0000000000f1');
select public.activate_pricing_policy((select id from public.pricing_policies where version = 'pilot-courier-comp-v3'));   -- the founder decision, simulated in this test
reset role;
select t.ok((select version = 'pilot-courier-comp-v3' and binding and (params->>'min_est_net_working_hourly_cents')::int = 2000
                    and (params->>'min_est_net_hourly_cents')::int = 2000 and (params->>'min_guaranteed_cents')::int = 700
                    and (params->>'min_cents_per_total_mile')::int = 110
               from public.active_policy('courier_compensation')), 'B74: once activated v3 is binding with the v2 floors unchanged');
select t.ok(exists (select 1 from public.audit_events where action = 'pricing_policy.activated' and after_data->>'version' = 'pilot-courier-comp-v3'
                    and actor_user_id = '00000000-0000-0000-0000-0000000000f1')
            and (select status = 'retired' from public.pricing_policies where version = 'pilot-courier-comp-v2'), 'B74: activation is audited to the person; v2 is retired, never edited');

------------------------------------------------------------------------------------------------------------------------
-- 2. Offer economics: each component separately; the working-hour floor binds
------------------------------------------------------------------------------------------------------------------------
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o1', t.ready_order('B74-1'));
insert into ids values ('r1', t.plan(array[t.id('o1')], '30 minutes'));
select t.ok((select x->'breakdown' ?& array['loaded_miles','pickup_travel_miles','between_stops_empty_miles','attributable_return_miles',
                     'merchant_wait_minutes','delivery_service_minutes','vehicle_cost_cents','return_vehicle_cost_cents','engaged_minutes','attributable_working_minutes']
              and x->'measures' ?& array['guaranteed_pay_cents','est_net_per_engaged_hour_cents','est_net_per_working_hour_incl_attributable_return_cents']
              and (x->'measures'->>'tips_included')::boolean = false
              and (x->'breakdown'->>'merchant_wait_minutes')::int = 3 and (x->'breakdown'->>'delivery_service_minutes')::int = 12
              and (x->'breakdown'->>'loaded_miles')::numeric > 0 and (x->'breakdown'->>'between_stops_empty_miles')::numeric = 0
              and (x->'breakdown'->>'attributable_return_miles')::numeric > 0
              and (x->'breakdown'->>'attributable_working_minutes')::int > (x->'breakdown'->>'engaged_minutes')::int
            from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 2000) x),
  'B74: offer economics separate loaded, pickup, between-stop, return, waiting, service and vehicle components; tips excluded');
select t.ok((select (x->>'ok')::boolean and (x->'measures'->>'est_net_per_working_hour_incl_attributable_return_cents')::int >= 2000
                    and (x->'measures'->>'est_net_per_engaged_hour_cents')::int >= 2000
               from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1')) x),
  'B74: the closed-form minimum pay clears >= $20 per working hour incl. return (and per engaged hour)');
select t.ok((select (x->>'ok')::boolean = false
               from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', t.offer_pay(t.id('r1'), '00000000-0000-0000-0000-0000000000e1') - 1) x),
  'B74: one cent below the minimum fails (the minimum is exact)');
-- a pay that meets the old engaged-hour floor only (what dispatch paid before B74) now fails on the working-hour floor
select t.ok((select (x->>'ok')::boolean = false and (x->'reasons')::text like '%per working hour (incl.%' and (x->'reasons')::text not like '%cents/hour below%'
               from (select t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1',
                       (e->'breakdown'->>'vehicle_cost_cents')::int + ceil(2000 * (e->'breakdown'->>'engaged_minutes')::numeric / 60)::int + 1) x
                       from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 2000) e) y),
  'B74 (L26): engaged-hour-only pay passes the old floor but fails $20 per working hour incl. attributable return');
select t.ok((select (x->>'ok')::boolean = false and jsonb_array_length(x->'reasons') >= 4
               from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e1', 200) x), 'B74: $2 for ~5 miles still fails every courier floor');
select t.throws(format($$select public.create_route_offer(%L, '00000000-0000-0000-0000-0000000000e1', 200)$$, t.id('r1')),
  'guaranteed pay 200 below minimum 700', 'B74: the $2 offer is refused at dispatch (G06 regression)');
-- position unknown: the return is charged at the policy cap (conservative for the courier)
reset role;
update public.courier_profiles set home_lat = null, home_lng = null where user_id = '00000000-0000-0000-0000-0000000000e2';
select t.ok((select (x->'breakdown'->>'attributable_return_miles')::numeric = 10 and not (x->'metrics'->>'pickup_position_known')::boolean
               from t.econ(t.id('r1'), '00000000-0000-0000-0000-0000000000e2', 2000) x), 'B74: unknown position charges the capped return (10 mi)');
update public.courier_profiles set home_lat = 29.4106, home_lng = -98.4936 where user_id = '00000000-0000-0000-0000-0000000000e2';

------------------------------------------------------------------------------------------------------------------------
-- 3. Quote: the working-hour floor is re-checked by the database
------------------------------------------------------------------------------------------------------------------------
select t.as_user('00000000-0000-0000-0000-0000000000a2');
insert into ids values ('q1', public.create_order('10000000-0000-0000-0000-00000000000a', t.order_payload('B74-Q'), 'idem-B74-Q'));
select t.as_service('00000000-0000-0000-0000-0000000000f2');
select t.throws(format($$select public.record_quote(%L, 1, jsonb_build_object('pricing_version','pilot-pricing-v2','compensation_version','pilot-courier-comp-v3',
    'inputs','{}'::jsonb,'breakdown',jsonb_build_object('metrics',t.quote_metrics(%L)),
    'price_cents',2899,'courier_pay_cents',%s,'variable_costs_cents',0,'contribution_cents',599,'distance_source','approximate','economically_viable',true))$$,
    t.id('q1'), t.id('q1'),
    (select greatest(700, ceil((m->>'total_miles')::numeric * 110)::int, ceil(2000 * (m->>'est_minutes')::int / 60.0 + (m->>'total_miles')::numeric * 32)::int + 1)
       from (select t.quote_metrics(t.id('q1')) m) z)),
  'per working hour', 'B74: a quote that pays only the engaged-hour floor is refused (working-hour floor incl. return)');

------------------------------------------------------------------------------------------------------------------------
-- 4. WF15 before pickup: free cancellation window, then compensation, posted exactly once
------------------------------------------------------------------------------------------------------------------------
insert into ids values ('a1', t.assign(t.id('r1'), '00000000-0000-0000-0000-0000000000e1'));
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order(t.id('o1'), 'cancelled', 'customer no longer needs it');
select t.ok((select covered_by = 'free_cancel_window' and amount_cents = 0 and phase = 'before_pickup' and entry_id is null and policy_version = 'pilot-courier-comp-v3'
               from t.comp('cancel:' || t.id('o1'))), 'WF15: a cancellation within 2 minutes of acceptance owes nothing (no journal entry)');
select t.ok((select status = 'cancelled' from public.routes where id = t.id('r1'))
            and not exists (select 1 from public.capacity_reservations where route_id = t.id('r1')),
  'B74: the last cancelled order ends the route as cancelled and releases the courier''s capacity');

insert into ids values ('o2', t.ready_order('B74-2'));
insert into ids values ('r2', t.plan(array[t.id('o2')], '40 minutes'));
insert into ids values ('a2', t.assign(t.id('r2'), '00000000-0000-0000-0000-0000000000e1'));
reset role;
update public.route_offers set responded_at = now() - interval '10 minutes' where id = t.id('a2');   -- prerequisite: accepted 10 min ago
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order(t.id('o2'), 'cancelled', 'merchant cancelled');
select t.ok((select covered_by = 'cancellation_compensation' and phase = 'before_pickup' and entry_id is not null
                    and amount_cents >= 300 and amount_cents <= (components->>'route_guarantee_cents')::int
                    and amount_cents = greatest(300, (components->>'pickup_travel_cents')::int)
               from t.comp('cancel:' || t.id('o2'))), 'WF15: after the free window the courier is paid max($3, pickup travel at the floor rate), capped at the guarantee');
reset role;
select t.ok((select sum(l.amount_cents) = (select amount_cents from t.comp('cancel:' || t.id('o2')))
               from public.journal_lines l join public.journal_entries e on e.id = l.entry_id
              where e.idempotency_key = 'wf15:' || (select assessment_key from t.comp('cancel:' || t.id('o2'))) and l.account_code = '5000'
                and l.courier_user_id = '00000000-0000-0000-0000-0000000000e1'), 'WF15: compensation is a courier accrual on the courier''s ledger');
-- duplicate prevention: replaying the assessment (same key) returns the same row and posts nothing new
reset role;
select app_private.assess_courier_compensation((select assessment_key from t.comp('cancel:' || t.id('o2'))), 'order_cancelled',
       t.id('r2'), '00000000-0000-0000-0000-0000000000e1', t.id('o2'), 'before_pickup');
select t.ok((select count(*) = 1 from public.courier_cancellation_compensation where order_id = t.id('o2'))
            and (select count(*) = 1 from public.journal_entries where idempotency_key like 'wf15:cancel:' || t.id('o2') || '%'),
  'WF15: a replayed assessment neither duplicates the record nor the payment');
select t.throws(format($$update public.courier_cancellation_compensation set amount_cents = 1 where order_id = %L$$, t.id('o2')), 'append-only',
  'WF15: assessments are append-only');
select t.ok(exists (select 1 from public.workflow_step_runs sr join public.workflow_instances i on i.id = sr.instance_id
                     where i.definition_code = 'WF15' and i.aggregate_id = t.id('o2')::text and sr.step_key = 'compensation_assessment'),
  'WF15: the compensation step is recorded on the order''s workflow by its event subscription');

------------------------------------------------------------------------------------------------------------------------
-- 5. After arrival: arrival fee + pickup travel + waiting beyond the included minutes
------------------------------------------------------------------------------------------------------------------------
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o3', t.ready_order('B74-3'));
insert into ids values ('r3', t.plan(array[t.id('o3')], '50 minutes'));
insert into ids values ('a3', t.assign(t.id('r3'), '00000000-0000-0000-0000-0000000000e1'));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.transition_order(t.id('o3'), 'arrived_pickup');
reset role;
update public.route_stops set arrived_at = now() - interval '25 minutes' where order_id = t.id('o3') and kind = 'pickup';  -- prerequisite: arrived 25 min ago
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order(t.id('o3'), 'cancelled', 'merchant could not fulfil');
select t.ok((select phase = 'after_arrival' and covered_by = 'cancellation_compensation'
                    and (components->>'waited_minutes_beyond_included')::int = 20 and (components->>'waiting_cents')::int = 20 * 34
                    and amount_cents = 500 + (components->>'pickup_travel_cents')::int + 20 * 34
               from t.comp('cancel:' || t.id('o3'))), 'WF15: after arrival the courier gets $5 + pickup travel + 20 min x 34c waiting');

------------------------------------------------------------------------------------------------------------------------
-- 6. Guarantee retained when other orders keep the route; ops reassignment compensates, courier release does not
------------------------------------------------------------------------------------------------------------------------
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o4', t.ready_order('B74-4')), ('o5', t.ready_order('B74-5'));
insert into ids values ('r4', t.plan(array[t.id('o4'), t.id('o5')], '3 hours'));
insert into ids values ('a4', t.assign(t.id('r4'), '00000000-0000-0000-0000-0000000000e2'));
reset role;
update public.route_offers set responded_at = now() - interval '10 minutes' where id = t.id('a4');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order(t.id('o4'), 'cancelled', 'one of two cancelled');
select t.ok((select covered_by = 'route_guarantee_retained' and amount_cents = 0 and entry_id is null from t.comp('cancel:' || t.id('o4')))
            and (select status = 'assigned' and courier_pay_cents = (select guaranteed_pay_cents from public.route_offers where id = t.id('a4'))
                   from public.routes where id = t.id('r4')),
  'WF15: with another order on the route the full guarantee is retained, so nothing extra is owed');
select public.reassign_route(t.id('r4'), 'rebalancing the evening');
select t.ok((select cause = 'route_reassigned' and covered_by = 'cancellation_compensation' and amount_cents >= 300 and entry_id is not null
                    and courier_user_id = '00000000-0000-0000-0000-0000000000e2'
               from public.courier_cancellation_compensation where route_id = t.id('r4') and cause = 'route_reassigned'),
  'WF15 (L26): an operations reassignment compensates the first courier for travel begun');
select t.ok((select status = 'planned' and courier_user_id is null from public.routes where id = t.id('r4')), 'reassignment returns the route to planning');
insert into ids values ('a5', t.assign(t.id('r4'), '00000000-0000-0000-0000-0000000000e1'));
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select public.courier_release_route(t.id('r4'), 'car trouble');
select t.ok(not exists (select 1 from public.courier_cancellation_compensation where route_id = t.id('r4')
                          and courier_user_id = '00000000-0000-0000-0000-0000000000e1'),
  'a courier releasing a route is neither penalized nor compensated');

------------------------------------------------------------------------------------------------------------------------
-- 7. After pickup / during return: custody cannot be abandoned; attempt + return pay covers it, once
------------------------------------------------------------------------------------------------------------------------
select t.as_service('00000000-0000-0000-0000-0000000000f2');
insert into ids values ('o6', t.ready_order('B74-6'));
insert into ids values ('r6', t.plan(array[t.id('o6')], '5 hours'));
insert into ids values ('a6', t.assign(t.id('r6'), '00000000-0000-0000-0000-0000000000e2'));
select t.as_user('00000000-0000-0000-0000-0000000000e2');
select public.transition_order(t.id('o6'), 'arrived_pickup');
select public.record_custody_event(t.id('o6'), 'pickup_scan', 'b74-pk-6', null, null, '{}', null, null, now());
select public.transition_order(t.id('o6'), 'picked_up');
select t.throws(format($$select public.transition_order(%L, 'cancelled', 'cancel after pickup')$$, t.id('o6')), 'invalid transition',
  'WF15: an order in custody cannot be cancelled (custody is never abandoned)');
select public.transition_order(t.id('o6'), 'failed', 'merchant recalled the parcel');
select t.as_user('00000000-0000-0000-0000-0000000000f2');
select public.transition_order(t.id('o6'), 'return_required', 'return to merchant');
select t.ok((select phase = 'after_pickup' and covered_by = 'attempt_and_return_pay' and amount_cents = 0 and entry_id is null
               from t.comp('return:' || t.id('o6'))), 'WF15: after pickup the attempt and the return are paid by the recovery flow; no second payment');
select t.throws(format($$select public.transition_order(%L, 'cancelled', 'cancel during return')$$, t.id('o6')), 'invalid transition',
  'WF15: a return in progress cannot be cancelled');

------------------------------------------------------------------------------------------------------------------------
-- 8. True earnings: engaged, working and available hours separately; tips excluded; own data only
------------------------------------------------------------------------------------------------------------------------
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select (x->>'routes')::int >= 3 and (x->>'cancellation_compensation_cents')::int > 0 and (x->>'available_minutes')::int > 0
                    and (x->>'working_minutes')::int > (x->>'engaged_minutes')::int
                    and x ?& array['net_per_engaged_hour_cents','net_per_working_hour_cents','earnings_per_available_hour_cents','loaded_miles',
                                   'pickup_miles','attributable_return_miles','merchant_wait_minutes','delivery_service_minutes','vehicle_expenses_cents']
               from public.courier_true_earnings('00000000-0000-0000-0000-0000000000e1', now() - interval '1 day', now() + interval '1 day') x),
  'B74: true earnings report every measure separately, including cancellation compensation');
select t.throws($$select public.courier_true_earnings('00000000-0000-0000-0000-0000000000e2', now() - interval '1 day', now())$$, 'not permitted',
  'B74: a courier cannot read another courier''s earnings');
select t.as_user('00000000-0000-0000-0000-0000000000a2');
select t.throws($$select public.courier_true_earnings('00000000-0000-0000-0000-0000000000e1', now() - interval '1 day', now())$$, 'not permitted',
  'B74: merchants cannot read courier earnings');
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select count(*) = (select count(*) from public.courier_cancellation_compensation where courier_user_id = '00000000-0000-0000-0000-0000000000e1')
               from public.courier_cancellation_compensation), 'B74: a courier sees only their own compensation assessments');
