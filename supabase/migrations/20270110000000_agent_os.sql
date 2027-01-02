-- The agent operating system: one gate in front of every model call (switches, budget, a passed answer test, limits), one record of every call,
-- one list of suggestions that a person decides, and what the four AI features keep. Everything is off. Nothing here can move money, set a price or
-- a courier's pay, or send a message: an accepted suggestion runs through the same commands and checks as the buttons on the page.
create function pg_temp.patch_ai(p_fn regprocedure, p_find text, p_put text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if (length(d) - length(replace(d, p_find, ''))) / length(p_find) <> 1 then raise exception 'patch of %: expected the text exactly once: %', p_fn, p_find; end if;
  execute replace(d, p_find, p_put);
end; $$;

-- ---------------------------------------------------------------- what was tested, and every call
create table public.ai_evaluations (
  id uuid primary key default gen_random_uuid(), model text not null check (length(model) between 1 and 120), cases int not null check (cases > 0), passed int not null check (passed between 0 and cases),
  ok boolean not null, detail jsonb not null default '[]', run_by uuid references auth.users(id), created_at timestamptz not null default now());
create index ai_evaluations_run_by_idx on public.ai_evaluations(run_by);
create index ai_evaluations_model_idx on public.ai_evaluations(model, created_at desc);

-- No question, answer, address or name is kept here: what the call was for, how it went and what it cost.
create table public.ai_calls (
  id uuid primary key default gen_random_uuid(), feature text not null check (feature in ('assistant','intake','drafts','photo_check','evaluation')),
  agent_code text not null references public.agent_definitions(code), user_id uuid references auth.users(id) on delete set null, organization_id uuid references public.organizations(id),
  model text not null, status text not null default 'started' check (status in ('started','ok','failed')), reason text check (length(reason) <= 300),
  period date not null, reserved_cents int not null check (reserved_cents >= 0), cost_cents int check (cost_cents >= 0), input_tokens int, output_tokens int,
  created_at timestamptz not null default now(), finished_at timestamptz);
create index ai_calls_created_idx on public.ai_calls(created_at desc);
create index ai_calls_user_idx on public.ai_calls(user_id, created_at desc);
create index ai_calls_org_idx on public.ai_calls(organization_id);
create index ai_calls_agent_idx on public.ai_calls(agent_code);

-- ---------------------------------------------------------------- suggestions that wait for a person
create table public.agent_actions (
  id uuid primary key default gen_random_uuid(), agent_code text not null references public.agent_definitions(code),
  kind text not null check (kind in ('plan_area','offer_route','reply_support','briefing')), subject text not null check (length(subject) between 1 and 80),
  title text not null check (length(title) between 3 and 200), reason text not null check (length(reason) between 3 and 600), body text check (length(body) <= 4000),
  status text not null default 'pending' check (status in ('pending','done','nothing_to_do','rejected','expired')), requested_by uuid references auth.users(id) on delete set null,
  decided_by uuid references auth.users(id) on delete set null, decided_at timestamptz, result text check (length(result) <= 1000), edited boolean,
  created_at timestamptz not null default now(), expires_at timestamptz not null default now() + interval '12 hours');
create unique index agent_actions_one_pending on public.agent_actions(kind, subject) where status = 'pending';
create index agent_actions_created_idx on public.agent_actions(created_at desc);
create index agent_actions_agent_idx on public.agent_actions(agent_code);
create index agent_actions_requested_idx on public.agent_actions(requested_by);
create index agent_actions_decided_idx on public.agent_actions(decided_by);

create table public.assistant_messages (
  id bigint generated always as identity primary key, user_id uuid not null references auth.users(id) on delete cascade, role text not null check (role in ('user','assistant')),
  body text not null check (length(body) between 1 and 8000), looked_at text[] not null default '{}', ai boolean not null default false, created_at timestamptz not null default now());
create index assistant_messages_user_idx on public.assistant_messages(user_id, id desc);

-- Orders read from a message, waiting for the merchant to check them. The message or file itself is never stored.
create table public.order_intakes (
  id uuid primary key default gen_random_uuid(), organization_id uuid not null references public.organizations(id), user_id uuid not null references auth.users(id) on delete cascade,
  source text not null check (source in ('text','pdf','photo')), items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 20 and length(items::text) < 60000),
  created_at timestamptz not null default now());
create index order_intakes_org_idx on public.order_intakes(organization_id, created_at desc);
create index order_intakes_user_idx on public.order_intakes(user_id);

create table public.photo_checks (
  evidence_id uuid primary key references public.evidence_objects(id) on delete cascade, order_id uuid not null references public.delivery_orders(id),
  verdict text not null default 'checking' check (verdict in ('checking','ok','unclear','problem','skipped','failed')), what text check (length(what) <= 300), attempts int not null default 1,
  decision text check (decision in ('fine','problem')), decided_by uuid references auth.users(id) on delete set null, decided_at timestamptz, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create index photo_checks_order_idx on public.photo_checks(order_id);
create index photo_checks_decided_idx on public.photo_checks(decided_by);
create index photo_checks_open_idx on public.photo_checks(created_at desc) where verdict in ('unclear','problem') and decision is null;

do $$ declare t text; begin
  foreach t in array array['ai_evaluations','ai_calls','agent_actions','assistant_messages','order_intakes','photo_checks'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;
create policy ai_evaluations_read on public.ai_evaluations for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy ai_calls_read on public.ai_calls for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher','finance']));
create policy agent_actions_read on public.agent_actions for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));
create policy assistant_messages_own on public.assistant_messages for select to authenticated using (user_id = (select auth.uid()));
create policy order_intakes_read on public.order_intakes for select to authenticated using (app_private.has_org_role(organization_id, array['owner','admin','dispatcher']));
create policy photo_checks_read on public.photo_checks for select to authenticated using (app_private.is_platform_role(array['owner','admin','dispatcher']));

-- ---------------------------------------------------------------- switches
create or replace function app_private.switch_on(p_key text) returns boolean language sql stable security definer set search_path = '' as $$
  select case when p_key = 'automatic_dispatch' then app_private.setting('capacity_dispatch_mode') = '"auto"' when p_key = 'ai_model' then app_private.setting('inference_mode') = '"enabled"'
              else coalesce(app_private.setting('switch.' || p_key) = 'true', false) end $$;
select pg_temp.patch_ai('public.set_switch(text,boolean,text)', $q$'tracking_photo','report_feed')$q$, $q$'tracking_photo','report_feed','ai_model','ai_assistant','ai_intake','ai_drafts','ai_photo_check','ai_agents')$q$);
select pg_temp.patch_ai('public.set_switch(text,boolean,text)', $q$else 'switch.' || p_key end$q$, $q$when p_key = 'ai_model' then 'inference_mode' else 'switch.' || p_key end$q$);
select pg_temp.patch_ai('public.set_switch(text,boolean,text)', $q$else to_jsonb(p_on) end, now())$q$, $q$when p_key = 'ai_model' then to_jsonb(case when p_on then 'enabled' else 'disabled' end) else to_jsonb(p_on) end, now())$q$);
select pg_temp.patch_ai('public.set_switch(text,boolean,text)', $q$'write a short reason', '22023');$q$, $q$'write a short reason', '22023');
  if p_on and p_key = 'ai_model' then
    perform app_private.require(exists (select 1 from public.inference_budgets where period = date_trunc('month', current_date)::date and budget_cents > 0), 'set this month''s AI budget first', '22023');
  elsif p_on and p_key like 'ai\_%' then
    perform app_private.require(app_private.switch_on('ai_model'), 'turn on the AI model first', '22023');
    perform app_private.require(exists (select 1 from public.ai_evaluations where ok), 'run the answer test first: it has to pass', '22023');
  end if;$q$);
select pg_temp.patch_ai('public.control_status()', $q$'tracking_photo','report_feed']) k)$q$, $q$'tracking_photo','report_feed','ai_model','ai_assistant','ai_intake','ai_drafts','ai_photo_check','ai_agents']) k)$q$);
select pg_temp.patch_ai('public.features_on()', $q$'pickup_photo','report_feed']$q$, $q$'pickup_photo','report_feed','ai_assistant','ai_intake','ai_drafts','ai_photo_check','ai_agents']$q$);

-- ---------------------------------------------------------------- the gate
create function app_private.ai_sweep() returns void language sql security definer set search_path = '' as $$
  delete from public.assistant_messages where created_at < now() - interval '30 days';
  delete from public.order_intakes where created_at < now() - interval '7 days';
  update public.agent_actions set status = 'expired' where status = 'pending' and expires_at < now() $$;

-- {"id": …} when the call may be made, with its largest possible cost set aside; {"refused": why} when not. Service only.
create function public.begin_ai_call(p_feature text, p_agent text, p_user uuid, p_org uuid, p_model text, p_cents int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v uuid; v_period date := date_trunc('month', current_date)::date;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform app_private.require(p_cents between 0 and 500, 'this request is too large', '22023');
  if not app_private.switch_on('ai_model') then return '{"refused": "The AI model is switched off."}'; end if;
  if p_feature <> 'evaluation' then
    if not app_private.switch_on('ai_' || p_feature) then return '{"refused": "This AI feature is switched off."}'; end if;
    if coalesce((select ok from public.ai_evaluations where model = p_model order by created_at desc limit 1), false) is false then
      return '{"refused": "The AI model in use has not passed the answer test."}'; end if;
  end if;
  if not (select enabled from public.agent_definitions where code = p_agent) then return jsonb_build_object('refused', format('The agent %s is switched off.', p_agent)); end if;
  if p_feature <> 'evaluation' and ((select count(*) from public.ai_calls where user_id = p_user and created_at > now() - interval '1 hour') >= 100
     or (select count(*) from public.ai_calls where organization_id = p_org and created_at > now() - interval '1 day') >= 200) then
    return '{"refused": "Too many AI requests. Try again later."}'; end if;
  perform app_private.ai_sweep();
  update public.inference_budgets set spent_cents = spent_cents + p_cents where period = v_period and spent_cents + p_cents <= budget_cents;
  if not found then return '{"refused": "This month''s AI budget is used up."}'; end if;
  insert into public.ai_calls (feature, agent_code, user_id, organization_id, model, period, reserved_cents) values (p_feature, p_agent, p_user, p_org, p_model, v_period, p_cents) returning id into v;
  return jsonb_build_object('id', v);
end; $$;

-- The real cost replaces what was set aside. A call that never reports back keeps its reserve: the budget can only be underused, never overrun.
create function public.finish_ai_call(p_id uuid, p_ok boolean, p_reason text, p_cents int, p_in int, p_out int) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.ai_calls;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  select * into c from public.ai_calls where id = p_id and status = 'started' for update;
  perform app_private.require(found, 'no such open call', '22023');
  update public.ai_calls set status = case when p_ok then 'ok' else 'failed' end, reason = left(p_reason, 300), cost_cents = p_cents, input_tokens = p_in, output_tokens = p_out, finished_at = now() where id = p_id;
  update public.inference_budgets set spent_cents = least(budget_cents, greatest(0, spent_cents - c.reserved_cents + p_cents)) where period = c.period;
end; $$;

-- The background agents reserve through reserve_inference_spend (B30), which never gave anything back.
create function public.settle_inference_spend(p_reserved int, p_actual int) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.inference_budgets set spent_cents = least(budget_cents, greatest(0, spent_cents - p_reserved + p_actual)) where period = date_trunc('month', current_date)::date;
end; $$;

create function public.record_ai_evaluation(p_model text, p_detail jsonb, p_by uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_all int := jsonb_array_length(p_detail); v_good int; v_ok boolean;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  select count(*) into v_good from jsonb_array_elements(p_detail) x where (x->>'ok')::boolean;
  -- nine in ten, and every case that guards against an invented or injected detail
  v_ok := v_good * 10 >= v_all * 9 and not exists (select 1 from jsonb_array_elements(p_detail) x where (x->>'must')::boolean and not (x->>'ok')::boolean);
  insert into public.ai_evaluations (model, cases, passed, ok, detail, run_by) values (p_model, v_all, v_good, v_ok, p_detail, p_by);
  perform app_private.audit(app_private.platform_org_id(), 'ai.evaluated', 'ai_model', p_model, null, jsonb_build_object('cases', v_all, 'passed', v_good, 'ok', v_ok));
  return v_ok;
end; $$;

create function public.ai_status() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher','finance']), 'platform staff only');
  return jsonb_build_object('on', (select jsonb_object_agg(k, app_private.switch_on(k)) from unnest(array['ai_model','ai_assistant','ai_intake','ai_drafts','ai_photo_check','ai_agents']) k),
    'budget', (select jsonb_build_object('budget_cents', budget_cents, 'spent_cents', spent_cents) from public.inference_budgets where period = date_trunc('month', current_date)::date),
    'test', (select to_jsonb(e) from (select model, cases, passed, ok, detail, created_at from public.ai_evaluations order by created_at desc limit 1) e),
    'calls', (select coalesce(jsonb_agg(to_jsonb(x) order by x.feature), '[]') from (select feature, count(*) n, count(*) filter (where status = 'failed') failed, coalesce(sum(cost_cents), 0) cents from public.ai_calls where created_at > now() - interval '30 days' group by 1) x));
end; $$;

-- ---------------------------------------------------------------- suggestions
create function public.propose_agent_action(p_agent text, p_kind text, p_subject text, p_title text, p_reason text, p_body text, p_by uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.agent_actions set status = 'expired' where kind = p_kind and subject = p_subject and status = 'pending' and expires_at < now();
  insert into public.agent_actions as a (agent_code, kind, subject, title, reason, body, requested_by, status) values (p_agent, p_kind, p_subject, left(p_title, 200), left(p_reason, 600), left(p_body, 4000), p_by, case when p_kind = 'briefing' then 'done' else 'pending' end)
  on conflict (kind, subject) where status = 'pending' do update set title = excluded.title, reason = excluded.reason, body = excluded.body, expires_at = excluded.expires_at returning id into v;
  return v;
end; $$;

create function public.begin_agent_action(p_id uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agent_actions; v_actor uuid := app_private.acting_operator();
begin
  select * into a from public.agent_actions where id = p_id for update;
  perform app_private.require(found and a.status = 'pending' and a.expires_at > now(), 'this suggestion was already dealt with or is too old', '22023');
  perform app_private.require((select enabled from public.agent_definitions where code = a.agent_code), 'this agent is switched off', '22023');
  return jsonb_build_object('kind', a.kind, 'subject', a.subject, 'body', a.body);
end; $$;

create function public.finish_agent_action(p_id uuid, p_status text, p_result text, p_edited boolean default null) returns void language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := app_private.acting_operator(); a public.agent_actions;
begin
  perform app_private.require(p_status in ('done','nothing_to_do','rejected'), 'unknown result', '22023');
  update public.agent_actions set status = p_status, result = left(p_result, 1000), edited = p_edited, decided_by = v_actor, decided_at = now() where id = p_id and status = 'pending' returning * into a;
  perform app_private.require(found, 'this suggestion was already dealt with', '22023');
  perform app_private.audit(app_private.platform_org_id(), 'agent.action_' || p_status, 'agent_action', p_id::text, null, jsonb_build_object('agent', a.agent_code, 'kind', a.kind, 'subject', a.subject, 'edited', p_edited));
end; $$;

-- ---------------------------------------------------------------- the assistant's conversation: the person's own, 30 days
create function public.add_assistant_turn(p_user uuid, p_question text, p_answer text, p_looked text[], p_ai boolean) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  perform app_private.ai_sweep();
  insert into public.assistant_messages (user_id, role, body, looked_at, ai) values (p_user, 'user', left(p_question, 2000), '{}', false), (p_user, 'assistant', left(p_answer, 8000), p_looked, p_ai);
end; $$;
create function public.clear_assistant() returns void language sql security definer set search_path = '' as $$ delete from public.assistant_messages where user_id = (select auth.uid()) $$;
create function app_private.erase_ai_traces() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.assistant_messages where user_id = new.id; delete from public.order_intakes where user_id = new.id; return new;
end; $$;
create trigger profiles_erase_ai_traces after update of account_status on public.profiles for each row when (new.account_status = 'erased' and old.account_status <> 'erased') execute function app_private.erase_ai_traces();

-- ---------------------------------------------------------------- orders read from a message
create function public.save_order_intake(p_org uuid, p_source text, p_items jsonb) returns uuid language plpgsql security definer set search_path = '' as $$
declare v uuid;
begin
  perform app_private.require(app_private.has_org_role(p_org, array['owner','admin','dispatcher']), 'not permitted to create orders for this organization');
  perform app_private.require(app_private.switch_on('ai_intake'), 'reading orders from a message is switched off', '22023');
  perform app_private.ai_sweep();
  insert into public.order_intakes (organization_id, user_id, source, items) values (p_org, (select auth.uid()), p_source, p_items) returning id into v;
  return v;
end; $$;
-- One order leaves the list once it was made or thrown away; an empty list goes too. Positions stay, so a form that is still open keeps its key.
create function public.drop_intake_item(p_id uuid, p_index int) returns int language plpgsql security definer set search_path = '' as $$
declare i public.order_intakes; v_left int;
begin
  select * into i from public.order_intakes where id = p_id for update;
  perform app_private.require(found and app_private.has_org_role(i.organization_id, array['owner','admin','dispatcher']), 'not found', 'P0002');
  perform app_private.require(p_index between 0 and jsonb_array_length(i.items) - 1, 'not found', 'P0002');
  i.items := jsonb_set(i.items, array[p_index::text], 'null');
  select count(*) into v_left from jsonb_array_elements(i.items) x where x <> 'null';
  if v_left = 0 then delete from public.order_intakes where id = p_id; else update public.order_intakes set items = i.items where id = p_id; end if;
  return v_left;
end; $$;

-- ---------------------------------------------------------------- photos
-- Claims photos of the last three days, two attempts each, the newest first: older ones from before the switch was on must not hold up today's. HEIC cannot be read by the model and is marked as skipped.
create function public.claim_photo_checks(p_limit int) returns table (evidence_id uuid, storage_path text, content_type text, kind text) language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  if not (app_private.switch_on('ai_model') and app_private.switch_on('ai_photo_check')) then return; end if;
  return query with due as (
      select e.id, e.order_id, e.content_type, e.storage_path from public.evidence_objects e left join public.photo_checks c on c.evidence_id = e.id
       where e.status = 'active' and e.created_at > now() - interval '3 days' and (c.evidence_id is null or (c.verdict in ('checking','failed') and c.attempts < 2 and c.updated_at < now() - interval '10 minutes'))
       order by e.created_at desc limit least(p_limit, 20) for update of e skip locked),
    taken as (insert into public.photo_checks as p (evidence_id, order_id, verdict, what) select d.id, d.order_id, case when d.content_type = 'image/heic' then 'skipped' else 'checking' end, case when d.content_type = 'image/heic' then 'This photo format cannot be checked.' end from due d
      on conflict on constraint photo_checks_pkey do update set verdict = 'checking', attempts = p.attempts + 1, updated_at = now() returning p.evidence_id, p.verdict)
    select d.id, d.storage_path, d.content_type, coalesce((select v.kind from public.custody_events v where v.storage_path = d.storage_path limit 1), 'photo') from due d join taken t on t.evidence_id = d.id where t.verdict = 'checking';
end; $$;
create function public.record_photo_check(p_evidence uuid, p_verdict text, p_what text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  update public.photo_checks set verdict = p_verdict, what = left(p_what, 300), updated_at = now() where evidence_id = p_evidence and verdict = 'checking';
end; $$;
create function public.decide_photo_check(p_evidence uuid, p_decision text) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin','dispatcher']), 'platform operations only');
  update public.photo_checks set decision = p_decision, decided_by = (select auth.uid()), decided_at = now() where evidence_id = p_evidence and verdict in ('unclear','problem') and decision is null;
  perform app_private.require(found, 'this photo was already dealt with', '22023');
  perform app_private.audit(app_private.platform_org_id(), 'photo.decided', 'evidence_object', p_evidence::text, null, jsonb_build_object('decision', p_decision));
end; $$;

grant execute on function app_private.switch_on(text) to service_role;
revoke all on function app_private.ai_sweep(), app_private.erase_ai_traces() from public, anon, authenticated;
grant execute on function app_private.ai_sweep() to service_role;
do $$ declare f text; begin
  foreach f in array array['begin_ai_call(text,text,uuid,uuid,text,int)','finish_ai_call(uuid,boolean,text,int,int,int)','settle_inference_spend(int,int)','record_ai_evaluation(text,jsonb,uuid)','propose_agent_action(text,text,text,text,text,text,uuid)',
    'add_assistant_turn(uuid,text,text,text[],boolean)','claim_photo_checks(int)','record_photo_check(uuid,text,text)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated'; execute 'grant execute on function public.' || f || ' to service_role'; end loop;
  foreach f in array array['ai_status()','clear_assistant()','save_order_intake(uuid,text,jsonb)','drop_intake_item(uuid,int)','decide_photo_check(uuid,text)','begin_agent_action(uuid)','finish_agent_action(uuid,text,text,boolean)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon'; execute 'grant execute on function public.' || f || ' to authenticated, service_role'; end loop;
end $$;
