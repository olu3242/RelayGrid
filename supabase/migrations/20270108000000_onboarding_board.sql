-- Onboarding from the command center: one list of everyone who is not finished yet, and links HQ can issue again or withdraw.
-- Before, HQ could not replace an expired owner link of a partner, and a courier who joined without saving a vehicle was visible nowhere.

-- Invitations HQ may manage: its own, a partner's owner link, and team links HQ staff issued into a partner. Links a partner made itself stay theirs.
create function app_private.hq_invitation(i public.invitations) returns boolean
language sql stable security definer set search_path = '' as $$
  select i.accepted_at is null and i.revoked_at is null and exists (select 1 from public.organizations o where o.id = i.organization_id and (o.kind = 'platform'
    or (o.kind in ('merchant','fleet','enterprise') and (i.role = 'owner' or exists (select 1 from public.organization_memberships m where m.organization_id = app_private.platform_org_id()
      and m.user_id = i.invited_by and m.role in ('owner','admin'))))))
$$;
revoke all on function app_private.hq_invitation(public.invitations) from public, anon, authenticated;

-- Returns the one-time code. p_replaces withdraws the earlier link of the same place and role, so a lost, expired or misaddressed one can be issued again.
create function public.invite_person(p_org uuid, p_email text, p_role text, p_replaces uuid default null) returns text
language plpgsql security definer set search_path = '' as $$
declare o public.organizations; old public.invitations; v_email text := lower(trim(coalesce(p_email, ''))); v_id uuid;
        v_token text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  perform app_private.require(v_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$', 'a valid email address is required', '22023');
  select * into o from public.organizations where id = p_org and status = 'active' for update;
  perform app_private.require(found and o.kind in ('platform','merchant','fleet','enterprise'), 'organization not found', 'P0002');
  perform app_private.require(coalesce(p_role = any(case o.kind when 'platform' then array['courier','dispatcher','finance','admin'] when 'fleet' then array['owner','admin','courier']
    else array['owner','admin','dispatcher','finance','viewer'] end), false), 'that role does not exist here', '22023');
  -- HQ hands over a partner once. After that only its own owner can appoint another.
  perform app_private.require(p_role <> 'owner' or not exists (select 1 from public.organization_memberships where organization_id = p_org and role = 'owner' and status = 'active'),
    'this business already has an owner, who can invite others', '22023');
  perform app_private.require(not exists (select 1 from public.organization_memberships m join auth.users u on u.id = m.user_id where m.organization_id = p_org and lower(u.email) = v_email),
    'this person is already a member', '23505');
  if p_replaces is not null then
    select * into old from public.invitations i where i.id = p_replaces and i.organization_id = p_org and i.role = p_role and app_private.hq_invitation(i) for update;
    perform app_private.require(found, 'that invitation was already used or withdrawn', '22023');
  end if;
  update public.invitations set revoked_at = now() where organization_id = p_org and accepted_at is null and revoked_at is null
    and (id = p_replaces or (lower(email) = v_email and expires_at <= now()));
  perform app_private.require(not exists (select 1 from public.invitations where organization_id = p_org and lower(email) = v_email and accepted_at is null and revoked_at is null),
    'this person already has an open invitation; use New link on it', '23505');
  insert into public.invitations (organization_id, email, role, token_hash, invited_by, expires_at)
  values (p_org, v_email, p_role, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), (select auth.uid()), now() + interval '7 days') returning id into v_id;
  perform app_private.audit(p_org, 'invitation.created', 'invitation', v_id::text, null, jsonb_build_object('email', v_email, 'role', p_role, 'by', 'platform', 'replaces', p_replaces));
  perform app_private.emit('invitation.created', p_org, v_id::text, jsonb_build_object('email', v_email, 'role', p_role));
  return v_token;
end; $$;

create function public.withdraw_invitation(p_invitation uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare i public.invitations;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  perform app_private.assert_privileged_session();
  select * into i from public.invitations x where x.id = p_invitation and app_private.hq_invitation(x) for update;
  perform app_private.require(found, 'that invitation was already used or withdrawn', '22023');
  update public.invitations set revoked_at = now() where id = p_invitation;
  perform app_private.audit(i.organization_id, 'invitation.revoked', 'invitation', p_invitation::text, null, jsonb_build_object('by', 'platform'));
end; $$;

-- Everyone who is not finished: businesses without an owner or a check, open links, couriers, and HQ staff without two-factor sign-in.
create function public.onboarding_board() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_hq uuid := app_private.platform_org_id(); v_mfa uuid[]; r jsonb;
begin
  perform app_private.require(app_private.is_platform_role(array['owner','admin']), 'platform owner/admin only');
  -- the identity provider's own table; absent in local databases, where two-factor sign-in is then unknown and not reported
  if to_regclass('auth.mfa_factors') is not null then
    execute 'select coalesce(array_agg(distinct user_id), ''{}'') from auth.mfa_factors where status = ''verified''' into v_mfa;
  end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.since), '[]') into r from (
    select o.kind, 'owner' role, o.id org, o.name org_name, null::uuid user_id, (select coalesce(nullif(p.display_name, ''), u.email) from public.organization_memberships m join auth.users u on u.id = m.user_id
        left join public.profiles p on p.id = m.user_id where m.organization_id = o.id and m.role = 'owner' and m.status = 'active' order by m.created_at limit 1) person,
      i.email, i.id invitation, i.expires_at link_until, o.verification_status verification, null::jsonb courier, null::boolean two_step, o.created_at since
      from public.organizations o left join lateral (select * from public.invitations i where i.organization_id = o.id and i.role = 'owner' and i.accepted_at is null and i.revoked_at is null
        order by i.created_at desc limit 1) i on true
     where o.kind in ('merchant','fleet','enterprise') and o.status = 'active' and (o.verification_status <> 'verified'
        or not exists (select 1 from public.organization_memberships m where m.organization_id = o.id and m.role = 'owner' and m.status = 'active'))
    union all
    select 'person', i.role, o.id, o.name, null, null, i.email, i.id, i.expires_at, null, null, null, i.created_at
      from public.invitations i join public.organizations o on o.id = i.organization_id
     where app_private.hq_invitation(i) and (o.kind = 'platform' or i.role <> 'owner')
    union all
    select 'person', 'courier', o.id, o.name, m.user_id, coalesce(nullif(p.display_name, ''), 'courier ' || right(m.user_id::text, 6)), case when o.id = v_hq then u.email end, null, null, null, null, null, m.created_at
      from public.organization_memberships m join public.organizations o on o.id = m.organization_id join auth.users u on u.id = m.user_id left join public.profiles p on p.id = m.user_id
     where m.role = 'courier' and m.status = 'active' and o.status = 'active' and not exists (select 1 from public.courier_profiles c where c.user_id = m.user_id)
    union all
    select 'person', 'courier', c.organization_id, q.organization_name, q.user_id, q.display_name, null, null, null, null,
      jsonb_build_object('status', q.status, 'documents', q.document_status, 'insurance', q.insurance_status, 'expires', q.eligibility_expires_on, 'screening', q.screening_status), null, q.created_at
      from public.courier_onboarding_queue() q join public.courier_profiles c on c.user_id = q.user_id
    union all
    select 'person', m.role, v_hq, (select name from public.organizations where id = v_hq), m.user_id, coalesce(nullif(p.display_name, ''), split_part(u.email, '@', 1)), u.email, null, null, null, null, false, m.created_at
      from public.organization_memberships m join auth.users u on u.id = m.user_id left join public.profiles p on p.id = m.user_id
     where m.organization_id = v_hq and m.status = 'active' and m.role in ('owner','admin','dispatcher','finance') and v_mfa is not null and not m.user_id = any(v_mfa)) x;
  return r;
end; $$;
revoke all on function public.invite_person(uuid, text, text, uuid), public.withdraw_invitation(uuid), public.onboarding_board() from public, anon;
grant execute on function public.invite_person(uuid, text, text, uuid), public.withdraw_invitation(uuid), public.onboarding_board() to authenticated;
