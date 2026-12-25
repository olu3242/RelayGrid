-- Platform bootstrap: the first HQ organization, its owner and the first territory. Until now these existed only in the
-- synthetic demo seed, which must never be applied to a hosted project.
-- One-time and connection-owner only: no API role (not even service_role) may execute it, so it is unreachable through the
-- Data API or a leaked service key. Run it with scripts/hosted/bootstrap-platform.ts. It creates no identity: the owner must
-- have signed up and verified their email first, and still needs MFA before any privileged action.
create function app_private.bootstrap_platform(p_owner_email text, p_org_name text, p_territory text, p_postal_codes text[], p_reason text)
returns jsonb language plpgsql set search_path = '' as $$
declare v_user uuid; v_row jsonb; v_n int; v_org uuid; v_territory uuid; v_codes text[];
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('relaygrid.bootstrap_platform'));
  perform app_private.require(not exists (select 1 from public.organizations where kind = 'platform'), 'platform is already bootstrapped', '55000');
  perform app_private.require(length(trim(coalesce(p_org_name, ''))) between 2 and 120, 'organization name required', '22023');
  perform app_private.require(length(trim(coalesce(p_territory, ''))) between 2 and 120, 'territory name required', '22023');
  perform app_private.require(length(trim(coalesce(p_reason, ''))) >= 10, 'a reason of at least 10 characters is required', '22023');
  select array_agg(distinct trim(c) order by trim(c)) into v_codes from unnest(p_postal_codes) c;
  perform app_private.require(coalesce(cardinality(v_codes), 0) > 0 and not exists (select 1 from unnest(v_codes) c where c is null or c !~ '^[0-9]{5}$'),
    'at least one five-digit postal code is required', '22023');

  select count(*) into v_n from auth.users u where lower(u.email) = lower(trim(p_owner_email));
  perform app_private.require(v_n = 1, 'exactly one account must exist for the owner email; sign up first', '22023');
  select u.id, to_jsonb(u) into v_user, v_row from auth.users u where lower(u.email) = lower(trim(p_owner_email));
  -- These columns belong to the hosted identity provider; the local stand-in table does not have them.
  perform app_private.require(not (v_row ? 'email_confirmed_at') or v_row ->> 'email_confirmed_at' is not null, 'the owner has not verified their email', '22023');
  perform app_private.require(v_row ->> 'deleted_at' is null and v_row ->> 'banned_until' is null, 'the owner account is deleted or banned', '22023');
  perform app_private.require(exists (select 1 from public.profiles where id = v_user and account_status = 'active'), 'the owner account is not active', '22023');

  insert into public.organizations (name, kind, verification_status) values (trim(p_org_name), 'platform', 'verified') returning id into v_org;
  insert into public.organization_memberships (organization_id, user_id, role) values (v_org, v_user, 'owner');
  insert into public.territories (name, operator_organization_id, status) values (trim(p_territory), v_org, 'pilot') returning id into v_territory;
  insert into public.territory_service_areas (territory_id, postal_code) select v_territory, c from unnest(v_codes) c;
  perform app_private.audit(v_org, 'platform.bootstrapped', 'organization', v_org::text, null,
    jsonb_build_object('owner_user_id', v_user, 'territory_id', v_territory, 'postal_codes', to_jsonb(v_codes), 'reason', trim(p_reason)));
  return jsonb_build_object('organization_id', v_org, 'owner_user_id', v_user, 'territory_id', v_territory, 'postal_codes', cardinality(v_codes));
end; $$;
revoke all on function app_private.bootstrap_platform(text, text, text, text[], text) from public, anon, authenticated, service_role;
