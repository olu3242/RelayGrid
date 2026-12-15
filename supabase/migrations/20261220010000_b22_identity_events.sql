-- B22 hosted identity lifecycle: append-only identity history and a session gate that every adapter (local or hosted)
-- consults before a session is issued or refreshed. Suspended accounts never receive a session, whatever the provider says.

create table public.identity_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id),
  event text not null check (event in ('sign_in','sign_in_refused','sign_out','session_refreshed','session_expired','mfa_enrolled',
    'mfa_verified','mfa_failed','password_changed','recovery_requested','email_verified','invite_accepted','org_switched')),
  provider text not null check (provider in ('local','supabase')),
  aal text check (aal in ('aal1','aal2')),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object' and octet_length(detail::text) <= 2000),
  occurred_at timestamptz not null default now()
);
create index identity_events_user_time on public.identity_events (user_id, occurred_at desc);
alter table public.identity_events enable row level security;
revoke all on public.identity_events from anon, authenticated;
grant select on public.identity_events to authenticated;
create policy identity_events_read on public.identity_events for select to authenticated
  using (user_id = (select auth.uid()) or app_private.is_platform_role(array['owner','admin']));
create trigger identity_events_immutable before update or delete on public.identity_events
  for each row execute function app_private.append_only();

-- Server path only: the application records identity events after the provider (or local adapter) answered.
create or replace function public.record_identity_event(p_user uuid, p_event text, p_provider text, p_aal text default null, p_detail jsonb default '{}')
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_id bigint;
begin
  perform app_private.require((select auth.uid()) is null, 'service only');
  -- never store secrets or raw tokens in identity history
  perform app_private.require(not (coalesce(p_detail, '{}') ?| array['password','access_token','refresh_token','code','secret','token_hash']),
    'identity history must not contain credentials', '22023');
  insert into public.identity_events (user_id, event, provider, aal, detail) values (p_user, p_event, p_provider, p_aal, coalesce(p_detail, '{}'))
  returning id into v_id;
  return v_id;
end; $$;
revoke all on function public.record_identity_event(uuid, text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_identity_event(uuid, text, text, text, jsonb) to service_role;

-- Session gate, evaluated as the user: may this identity hold a session right now? Missing profile = no.
create or replace function public.session_gate() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v public.profiles;
begin
  perform app_private.require((select auth.uid()) is not null, 'session required');
  select * into v from public.profiles where id = (select auth.uid());
  if not found then return jsonb_build_object('allowed', false, 'reason', 'no profile'); end if;
  if v.account_status <> 'active' then return jsonb_build_object('allowed', false, 'reason', 'account ' || v.account_status); end if;
  return jsonb_build_object('allowed', true,
    'privileged', app_private.is_platform_role(array['owner','admin','dispatcher','finance']),
    'mfa_required', app_private.is_platform_role(array['owner','admin','dispatcher','finance'])
                    and coalesce((app_private.setting('enforce_mfa_for_privileged'))::boolean, true));
end; $$;
revoke all on function public.session_gate() from public, anon;
grant execute on function public.session_gate() to authenticated;
