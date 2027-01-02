-- Onboarding from the command center: who may issue, replace and withdraw a link, and what the list shows.
\ir _helpers.sql
\ir _fixtures.sql
\set HQ 00000000-0000-0000-0000-0000000000f1
create temp table ids (k text primary key, v text); grant all on ids to public;
create function t.v(k text) returns text language sql as $$ select v from ids where k = $1 $$;
create function t.hq(aal text default 'aal2') returns void language sql as $$ select t.as_claims('00000000-0000-0000-0000-0000000000f1', jsonb_build_object('aal', aal)) $$;
create function t.row_for(what text) returns jsonb language sql as $$ select x from jsonb_array_elements(public.onboarding_board()) x where what in (x->>'email', x->>'person', x->>'org_name') limit 1 $$;
grant execute on all functions in schema t to public;
insert into auth.users values ('00000000-0000-0000-0000-000000000901', 'new.owner@shop.test'), ('00000000-0000-0000-0000-000000000902', 'dana@couriers.test'), ('00000000-0000-0000-0000-000000000903', 'other@shop.test');

-- who may: only an HQ owner or administrator, in a two-factor session
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.onboarding_board()$$, '42501', 'a dispatcher cannot read the list');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-0000000000f0', 'x@y.test', 'courier')$$, '42501', 'nor invite');
select t.as_claims('00000000-0000-0000-0000-0000000000a1', '{"aal":"aal2"}');
select t.throws($$select public.onboarding_board()$$, '42501', 'a merchant owner cannot read the list');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-00000000000b', 'x@y.test', 'admin')$$, '42501', 'nor invite into another shop');
select t.as_user(null);
select t.throws($$select public.onboarding_board()$$, '42501', 'nor an anonymous caller');
select t.hq('aal1');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-0000000000f0', 'x@y.test', 'courier')$$, 'multi-factor', 'inviting needs two-factor verification');

-- a merchant, from nothing to ready
select t.hq();
insert into ids select 'shop', r->>'organization_id' from public.create_partner_organization('New Shop', 'merchant', 'wrong@shop.test') r;
select t.ok(t.row_for('New Shop') @> '{"kind":"merchant","role":"owner","person":null,"email":"wrong@shop.test","verification":"unverified"}', 'a new merchant is on the list with its open link');
insert into ids select 'inv', t.row_for('New Shop')->>'invitation';
insert into ids select 'tok', public.invite_person(t.v('shop')::uuid, ' New.Owner@shop.test ', 'owner', t.v('inv')::uuid);
select t.ok(t.row_for('New Shop')->>'email' = 'new.owner@shop.test', 'a wrong address is corrected');
select t.throws(format($$select public.invite_person(%L, 'other@shop.test', 'owner', %L)$$, t.v('shop'), t.v('inv')), 'already used or withdrawn', 'the replaced link cannot be replaced twice');
reset role;
select t.ok((select revoked_at is not null from public.invitations where id = t.v('inv')::uuid), 'the earlier link stopped working');
update public.invitations set expires_at = now() - interval '1 minute' where organization_id = t.v('shop')::uuid and revoked_at is null;
select t.hq();
update ids set v = public.invite_person(t.v('shop')::uuid, 'new.owner@shop.test', 'owner', (t.row_for('New Shop')->>'invitation')::uuid) where k = 'tok';
select t.as_claims('00000000-0000-0000-0000-000000000903', '{}');
select t.throws(format('select public.accept_invitation(%L)', t.v('tok')), 'different email', 'the link works only for its own address');
select t.as_claims('00000000-0000-0000-0000-000000000901', '{}');
select public.accept_invitation(t.v('tok'));
select t.hq();
select t.ok(t.row_for('New Shop')->>'person' is not null and t.row_for('New Shop')->>'invitation' is null, 'the owner has joined');
select t.throws(format($$select public.invite_person(%L, 'other@shop.test', 'owner')$$, t.v('shop')), 'already has an owner', 'HQ cannot add a second owner');
select public.set_organization_verification(t.v('shop')::uuid, 'verified', 'registration checked');
select t.ok(t.row_for('New Shop') is null, 'a ready merchant leaves the list');

-- people inside a partner
insert into ids select 'staff', public.invite_person(t.v('shop')::uuid, 'other@shop.test', 'dispatcher');
select t.ok(t.row_for('other@shop.test') @> '{"kind":"person","role":"dispatcher","org_name":"New Shop"}', 'a team link made by HQ is on the list');
select t.throws(format($$select public.invite_person(%L, 'other@shop.test', 'viewer')$$, t.v('shop')), 'open invitation', 'no second link for the same person');
select t.throws(format($$select public.invite_person(%L, 'new.owner@shop.test', 'viewer')$$, t.v('shop')), 'already a member', 'nor for a member');
select t.throws(format($$select public.invite_person(%L, 'z@shop.test', 'courier')$$, t.v('shop')), '22023', 'a shop has no couriers');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-0000000000f0', 'z@shop.test', 'owner')$$, '22023', 'a second HQ owner is not made here');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-0000000000f0', 'not an address', 'courier')$$, '22023', 'an address is required');
select t.throws($$select public.invite_person('10000000-0000-0000-0000-0000000000f0', 'z@shop.test', null)$$, '22023', 'so is a role');
select public.withdraw_invitation((t.row_for('other@shop.test')->>'invitation')::uuid);
select t.ok(t.row_for('other@shop.test') is null, 'a withdrawn link leaves the list');
select t.as_claims('00000000-0000-0000-0000-000000000903', '{}');
select t.throws(format('select public.accept_invitation(%L)', t.v('staff')), 'not valid', 'and no longer works');

-- a link the merchant made itself is theirs: not listed, not replaceable, not withdrawable
select t.as_claims('00000000-0000-0000-0000-0000000000a1', '{"aal":"aal2"}');
select public.create_invitation('10000000-0000-0000-0000-00000000000a', 'private@alamo.test', 'viewer');
insert into ids select 'theirs', id::text from public.invitations where email = 'private@alamo.test';
select t.hq();
select t.ok(t.row_for('private@alamo.test') is null, 'a merchant''s own invitation is not shown to HQ');
select t.throws(format('select public.withdraw_invitation(%L)', t.v('theirs')), '22023', 'nor withdrawn by HQ');
select t.throws(format($$select public.invite_person('10000000-0000-0000-0000-00000000000a', 'p2@alamo.test', 'viewer', %L)$$, t.v('theirs')), '22023', 'nor replaced by HQ');

-- a courier, from nothing to active
insert into ids select 'dana', public.invite_person('10000000-0000-0000-0000-0000000000f0', 'dana@couriers.test', 'courier');
select t.as_claims('00000000-0000-0000-0000-000000000902', '{}');
select public.accept_invitation(t.v('dana'));
select t.hq();
select t.ok(t.row_for('dana@couriers.test') @> '{"role":"courier","courier":null,"user_id":"00000000-0000-0000-0000-000000000902"}', 'a courier who joined without saving a vehicle is on the list');
select t.as_claims('00000000-0000-0000-0000-000000000902', '{}');
select public.upsert_my_courier_profile('{"vehicle_type":"car","home_lat":29.4106,"home_lng":-98.4936}');
select t.hq();
select t.ok((select count(*) = 1 and bool_and(x->'courier' @> '{"status":"onboarding","documents":"unverified"}') from jsonb_array_elements(public.onboarding_board()) x where x->>'user_id' = '00000000-0000-0000-0000-000000000902'), 'listed once, waiting for a review');
select public.set_courier_verification('00000000-0000-0000-0000-000000000902', 'verified', 'verified', current_date + 200, 'manual');
select public.set_courier_status('00000000-0000-0000-0000-000000000902', 'active', 'documents checked');
select t.ok(not exists (select 1 from jsonb_array_elements(public.onboarding_board()) x where x->>'user_id' = '00000000-0000-0000-0000-000000000902'), 'an active courier leaves the list');

-- HQ staff without two-factor sign-in, where the identity provider's table exists
select t.ok(not exists (select 1 from jsonb_array_elements(public.onboarding_board()) x where x->>'two_step' is not null), 'without that table nothing is claimed');
reset role;
create table auth.mfa_factors (user_id uuid, status text);
insert into auth.mfa_factors values (:'HQ', 'verified'), ('00000000-0000-0000-0000-0000000000f2', 'unverified');
select t.hq();
select t.ok(t.row_for('ops@relaygrid.test') @> '{"role":"dispatcher","two_step":false}' and t.row_for('hq@relaygrid.test') is null, 'only staff who have not finished it are listed');
reset role;
select t.ok((select count(*) = 4 from public.audit_events where action = 'invitation.created' and after_data->>'by' = 'platform') and exists (select 1 from public.audit_events where action = 'invitation.revoked' and after_data->>'by' = 'platform'), 'each link and withdrawal is audited');
select t.ok(not exists (select 1 from public.audit_events a, ids where a::text like '%' || ids.v || '%' and ids.k in ('tok','staff','dana')), 'no audit record holds a working code');
