-- The agent operating system: what must be true before a model is called, what a call costs, and that every suggestion waits for a person.
\ir _helpers.sql
\ir _fixtures.sql
\set HQ 00000000-0000-0000-0000-0000000000f1
\set OPS 00000000-0000-0000-0000-0000000000f2
\set FIN 00000000-0000-0000-0000-0000000000f3
\set OWNER 00000000-0000-0000-0000-0000000000a1
\set ALAMO 10000000-0000-0000-0000-00000000000a
create function t.hq() returns void language sql as $$ select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}') $$;
create function t.call(f text, cents int default 10) returns jsonb language sql as $$ select public.begin_ai_call(f, 'SAGE', '00000000-0000-0000-0000-0000000000f1', null, 'test-model', cents) $$;
create function t.spent() returns int language sql security definer as $$ select spent_cents from public.inference_budgets where period = date_trunc('month', current_date)::date $$;
create temp table k (n text primary key, id uuid); grant all on k to public;
grant execute on all functions in schema t to public;

-- switches: budget, then the model, then a passed test, then a feature
select t.as_service();
select t.ok(t.call('assistant')->>'refused' like '%switched off%', 'agent os: no call while the model is off');
select t.hq();
select t.throws($$select public.set_switch('ai_model', true, 'database test')$$, 'budget first', 'agent os: the model needs a budget');
select public.set_inference_budget(current_date, 100);
select t.throws($$select public.set_switch('ai_assistant', true, 'database test')$$, 'AI model first', 'agent os: a feature needs the model');
select public.set_switch('ai_model', true, 'database test');
select t.ok((public.ai_status()->'on'->>'ai_model')::boolean, 'agent os: the owner turns the model on');
select t.throws($$select public.set_switch('ai_assistant', true, 'database test')$$, 'answer test first', 'agent os: a feature needs a passed test');
select t.as_service();
select t.ok(not public.record_ai_evaluation('test-model', '[{"name":"a","must":true,"ok":false},{"name":"b","ok":true},{"name":"c","ok":true},{"name":"d","ok":true},{"name":"e","ok":true},{"name":"f","ok":true},{"name":"g","ok":true},{"name":"h","ok":true},{"name":"i","ok":true},{"name":"j","ok":true}]', :'HQ'), 'agent os: one wrong answer that must be right fails the test');
select t.ok(public.record_ai_evaluation('test-model', '[{"name":"a","must":true,"ok":true}]', :'HQ'), 'agent os: a clean test passes');
select t.hq(); select public.set_switch('ai_assistant', true, 'database test');
select t.as_service();
select t.ok(public.begin_ai_call('assistant', 'SAGE', :'HQ', null, 'another-model', 10)->>'refused' like '%answer test%', 'agent os: another model needs its own test');
select t.ok(t.call('intake')->>'refused' like '%feature%', 'agent os: each feature has its own switch');

-- money: the reserve is taken first, the rest comes back, and the budget is never passed
insert into k select 'call', (t.call('assistant', 60)->>'id')::uuid;
select t.ok(t.spent() = 60, 'agent os: the largest possible cost is set aside');
select t.ok(t.call('assistant', 60)->>'refused' like '%budget%', 'agent os: what does not fit the budget is refused');
select public.finish_ai_call((select id from k where n = 'call'), true, null, 2, 900, 100);
select t.ok(t.spent() = 2, 'agent os: what was not used comes back');
select t.throws(format('select public.finish_ai_call(%L, true, null, 2, 1, 1)', (select id from k where n = 'call')), 'no such open call', 'agent os: a call is settled once');
select public.reserve_inference_spend(50), public.settle_inference_spend(50, 3);
select t.ok(t.spent() = 5, 'agent os: the background agents give back what they did not use');
select t.ok((select count(*) = 0 from information_schema.columns where table_name = 'ai_calls' and column_name in ('prompt','question','answer','body')), 'agent os: the record of calls has no place for their content');
select t.hq(); select public.set_agent_enabled('SAGE', false, 'database test');
select t.as_service(); select t.ok(t.call('assistant')->>'refused' like '%SAGE%', 'agent os: a stopped agent makes no call');
select t.hq(); select public.set_agent_enabled('SAGE', true);

-- who may use what
select t.as_user(:'OPS');
select t.throws($$select public.begin_ai_call('assistant','SAGE',null,null,'test-model',1)$$, 'permission denied', 'agent os: no signed-in person starts a call directly');
select t.throws($$select public.propose_agent_action('ATLAS','plan_area','x','abc','abc',null,null)$$, 'permission denied', 'agent os: nor writes a suggestion');
select t.throws($$insert into public.agent_actions (agent_code, kind, subject, title, reason) values ('ATLAS','plan_area','x','abc','abc')$$, 'permission denied', 'agent os: tables are written through functions only');
select t.as_user(:'OWNER');
select t.throws('select public.ai_status()', 'platform staff', 'agent os: a merchant cannot read the AI figures');
select t.ok((select count(*) = 0 from public.ai_calls) and (select count(*) = 0 from public.ai_evaluations), 'agent os: nor the calls');

-- suggestions
select t.as_service();
insert into k select 'plan', public.propose_agent_action('ATLAS', 'plan_area', 'area-1', 'Plan the area', 'Orders wait', null, :'HQ');
select t.ok(public.propose_agent_action('ATLAS', 'plan_area', 'area-1', 'Plan the area now', 'More orders wait', null, :'HQ') = (select id from k where n = 'plan'), 'agent os: the same suggestion is not listed twice');
select t.throws($$select public.propose_agent_action('FINN', 'pay_courier', 'x', 'Pay a courier', 'because', null, null)$$, '23514', 'agent os: only the listed kinds can be suggested');
select t.throws(format('select public.begin_agent_action(%L)', (select id from k where n = 'plan')), 'operations member', 'agent os: no person, no action');
select t.as_user(:'FIN');
select t.throws(format('select public.finish_agent_action(%L, ''rejected'', null)', (select id from k where n = 'plan')), 'operations member', 'agent os: finance does not decide operations');
select t.as_user(:'OPS');
select public.finish_agent_action((select id from k where n = 'plan'), 'rejected', null);
select t.ok((select status = 'rejected' and decided_by = :'OPS' from public.agent_actions where id = (select id from k where n = 'plan')), 'agent os: the decision keeps the person');
select t.throws(format('select public.begin_agent_action(%L)', (select id from k where n = 'plan')), 'already dealt with', 'agent os: a decided suggestion cannot run');
reset role;
select t.ok(exists (select 1 from public.audit_events where action = 'agent.action_rejected'), 'agent os: decisions are audited');

-- conversations and read orders: one's own, and not for ever
select t.as_service();
select public.add_assistant_turn(:'HQ', 'question', 'answer', '{}', true);
select t.as_user(:'OPS'); select t.ok((select count(*) = 0 from public.assistant_messages), 'agent os: nobody reads another person''s conversation');
select t.as_user(:'HQ'); select t.ok((select count(*) = 2 from public.assistant_messages), 'agent os: the person reads their own');
select public.clear_assistant(); select t.ok((select count(*) = 0 from public.assistant_messages), 'agent os: and can delete it');
select t.as_user(:'OWNER');
select t.throws(format($$select public.save_order_intake(%L, 'text', '[{"dropoff_address":"x"}]')$$, :'ALAMO'), 'switched off', 'agent os: no read orders while that is off');
select t.hq(); select public.set_switch('ai_intake', true, 'database test');
select t.as_user(:'OWNER');
insert into k select 'intake', public.save_order_intake(:'ALAMO', 'text', '[{"dropoff_address":"x"},{"dropoff_address":"y"}]');
select t.as_user('00000000-0000-0000-0000-0000000000b1');
select t.ok((select count(*) = 0 from public.order_intakes), 'agent os: another merchant does not see them');
select t.throws(format('select public.drop_intake_item(%L, 0)', (select id from k where n = 'intake')), 'not found', 'agent os: nor remove them');
select t.as_user(:'HQ'); select t.ok((select count(*) = 0 from public.order_intakes), 'agent os: nor does our own staff');
select t.as_user(:'OWNER');
select t.ok(public.drop_intake_item((select id from k where n = 'intake'), 0) = 1, 'agent os: one order leaves');
select t.ok((select items->0 = 'null' and items->1->>'dropoff_address' = 'y' from public.order_intakes), 'agent os: the other keeps its place');
select t.ok(public.drop_intake_item((select id from k where n = 'intake'), 1) = 0, 'agent os: the last one leaves');
select t.ok((select count(*) = 0 from public.order_intakes), 'agent os: an empty list goes');
select public.save_order_intake(:'ALAMO', 'text', '[{"dropoff_address":"z"}]');
reset role;
update public.order_intakes set created_at = now() - interval '8 days';
insert into public.assistant_messages (user_id, role, body, created_at) values (:'HQ', 'user', 'old', now() - interval '31 days');
select t.as_service(); select app_private.ai_sweep();
reset role;
select t.ok((select count(*) = 0 from public.order_intakes) and (select count(*) = 0 from public.assistant_messages), 'agent os: read orders go after 7 days, conversations after 30');

-- photos
select t.as_service(); select t.ok((select count(*) = 0 from public.claim_photo_checks(5)), 'agent os: no photo is taken while that is off');

-- off is off
select t.as_user(:'OPS'); select public.set_switch('ai_model', false, 'database test');
select t.as_service(); select t.ok(t.call('assistant')->>'refused' like '%switched off%', 'agent os: a dispatcher stops all AI at once');
