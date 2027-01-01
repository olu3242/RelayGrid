-- B96: proof photos reach the people who may see them. A person who sent a package themselves (no merchant) may open the proof photos of
-- their own order; everything else about evidence access is unchanged (B26): same "not found" for strangers, purge check, access log.
create or replace function public.authorize_evidence_access(p_path text, p_action text default 'view') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.evidence_objects; v_visible boolean;
begin
  perform app_private.require(p_action in ('view','link_issued'), 'unknown access action', '22023');
  select * into v from public.evidence_objects where storage_path = p_path;
  perform app_private.require(found, 'evidence not found', '42501');
  if (select auth.uid()) is null then v_visible := true;
  else
    select app_private.is_platform_role(array['owner','admin','dispatcher'])
           or exists (select 1 from public.delivery_orders o where o.id = v.order_id
                       and app_private.order_actor_scopes(o) && array['courier','merchant','customer'])
      into v_visible;
  end if;
  perform app_private.require(v_visible, 'evidence not found', '42501');     -- same message: no existence oracle
  perform app_private.require(v.status = 'active', 'evidence purged under retention policy', '22023');
  insert into public.evidence_access_log (object_id, actor_id, action, detail) values (v.id, app_private.actor_id(), p_action, '{}');
  return jsonb_build_object('id', v.id, 'backend', v.backend, 'sha256', v.sha256, 'content_type', v.content_type, 'size_bytes', v.size_bytes);
end; $$;

-- B98: set_account_status takes a user id, which no screen could supply. Exact address only (no browsing of accounts); every look-up is audited.
create function public.find_account(p_email text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_email text := lower(trim(coalesce(p_email, '')));
begin
  perform app_private.require(app_private.is_platform_staff(), 'platform staff only', '42501');
  perform app_private.assert_privileged_session();
  perform app_private.require(v_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'enter the full email address', '22023');
  select u.id into v_id from auth.users u join public.profiles p on p.id = u.id where lower(u.email) = v_email;
  perform app_private.audit(null, 'account.looked_up', 'profile', v_id::text, null, jsonb_build_object('found', v_id is not null));
  return v_id;
end; $$;

create function public.account_overview(p_user uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform app_private.require(app_private.is_platform_staff(), 'platform staff only', '42501');
  perform app_private.assert_privileged_session();
  return (select jsonb_build_object('user_id', p.id, 'email', u.email, 'display_name', p.display_name, 'status', p.account_status, 'reason', p.suspended_reason,
            'memberships', coalesce((select jsonb_agg(jsonb_build_object('organization', o.name, 'role', m.role, 'status', m.status) order by o.name)
                                       from public.organization_memberships m join public.organizations o on o.id = m.organization_id where m.user_id = p.id), '[]'))
            from public.profiles p join auth.users u on u.id = p.id where p.id = p_user);
end; $$;
revoke all on function public.find_account(text), public.account_overview(uuid) from public, anon;
grant execute on function public.find_account(text), public.account_overview(uuid) to authenticated;
