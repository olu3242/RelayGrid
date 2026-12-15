-- B41: rate limiting for public and credential endpoints. Fixed windows in the database, so every app instance shares
-- one count (no extra infrastructure). Subjects are hashed by the server before they arrive (no raw IPs or emails stored).
-- Limits are rows, changeable by platform owner/admin with an audit record. Buckets are pruned by B50.

create table app_private.rate_limit_policies (
  scope text primary key check (scope ~ '^[a-z][a-z0-9_]{2,40}$'),
  max_hits int not null check (max_hits between 1 and 100000),
  window_seconds int not null check (window_seconds between 1 and 86400),
  note text not null
);
insert into app_private.rate_limit_policies values
  ('signin_ip',        20,   900, 'sign-in attempts per client per 15 min'),
  ('signin_account',    8,   900, 'sign-in attempts per email per 15 min (credential stuffing)'),
  ('recovery_account',  3,  3600, 'password recovery requests per email per hour'),
  ('interest_ip',       5,  3600, 'pilot-interest submissions per client per hour'),
  ('coverage_ip',      60,   600, 'ZIP coverage checks per client per 10 min'),
  ('tracking_ip',     120,   600, 'tracking page views per client per 10 min (token guessing)'),
  ('feedback_token',    5,  3600, 'feedback submissions per tracking token per hour'),
  ('courier_sync_user',120,   60, 'offline sync batches per courier per minute');

create table app_private.rate_limit_buckets (
  scope text not null references app_private.rate_limit_policies(scope),
  subject text not null check (subject ~ '^[0-9a-f]{64}$'),
  window_start timestamptz not null,
  hits int not null default 0,
  primary key (scope, subject, window_start)
);
create index rate_limit_buckets_window_idx on app_private.rate_limit_buckets (window_start);

-- Count one hit and decide. Atomic (one upsert); returns allowed/remaining/retry_after_seconds.
create or replace function public.rate_limit_hit(p_scope text, p_subject text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p app_private.rate_limit_policies; v_start timestamptz; v_hits int;
begin
  perform app_private.require((select auth.uid()) is null, 'rate limits are applied by the server', '42501');
  select * into p from app_private.rate_limit_policies where scope = p_scope;
  perform app_private.require(found, 'unknown rate limit scope', '22023');
  perform app_private.require(p_subject ~ '^[0-9a-f]{64}$', 'subject must be a SHA-256 hex digest', '22023');
  v_start := to_timestamp(floor(extract(epoch from now()) / p.window_seconds) * p.window_seconds);
  insert into app_private.rate_limit_buckets (scope, subject, window_start, hits) values (p_scope, p_subject, v_start, 1)
  on conflict (scope, subject, window_start) do update set hits = app_private.rate_limit_buckets.hits + 1
  returning hits into v_hits;
  return jsonb_build_object('allowed', v_hits <= p.max_hits, 'remaining', greatest(p.max_hits - v_hits, 0),
    'retry_after_seconds', case when v_hits <= p.max_hits then 0
      else ceil(extract(epoch from (v_start + make_interval(secs => p.window_seconds) - now())))::int end);
end; $$;
revoke all on function public.rate_limit_hit(text, text) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, text) to service_role;

create or replace function public.set_rate_limit(p_scope text, p_max int, p_window int, p_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 10, 'a reason is required', '22023');
  select to_jsonb(x) into v_before from app_private.rate_limit_policies x where scope = p_scope;
  perform app_private.require(v_before is not null, 'unknown rate limit scope', '22023');
  update app_private.rate_limit_policies set max_hits = p_max, window_seconds = p_window where scope = p_scope;
  perform app_private.audit(app_private.platform_org_id(), 'rate_limit.changed', 'rate_limit_policy', p_scope, v_before,
    jsonb_build_object('max_hits', p_max, 'window_seconds', p_window, 'reason', trim(p_reason)));
end; $$;
revoke all on function public.set_rate_limit(text, int, int, text) from public, anon;
grant execute on function public.set_rate_limit(text, int, int, text) to authenticated;

create or replace function public.rate_limit_policies() returns setof app_private.rate_limit_policies
language sql stable security definer set search_path = '' as $$
  select * from app_private.rate_limit_policies where app_private.is_platform_staff() order by scope
$$;
revoke all on function public.rate_limit_policies() from public, anon;
grant execute on function public.rate_limit_policies() to authenticated;
