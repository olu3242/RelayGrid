-- B04 identity: invitations, membership admin, suspension, MFA gate, workspaces, outbox.
\ir _helpers.sql
insert into auth.users values
 ('00000000-0000-0000-0000-0000000000f1','hq@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000f2','dispatch@relaygrid.test'),
 ('00000000-0000-0000-0000-0000000000a1','owner@merchant.test'),
 ('00000000-0000-0000-0000-0000000000a2','admin@merchant.test'),
 ('00000000-0000-0000-0000-0000000000a3','new.hire@merchant.test'),
 ('00000000-0000-0000-0000-0000000000a4','other@merchant.test'),
 ('00000000-0000-0000-0000-0000000000e1','courier@relaygrid.test');
insert into public.organizations (id,name,kind) values
 ('10000000-0000-0000-0000-0000000000f0','RelayGrid HQ','platform'),
 ('10000000-0000-0000-0000-00000000000a','Alamo Florist','merchant');
insert into public.organization_memberships (organization_id,user_id,role) values
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f1','owner'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000f2','dispatcher'),
 ('10000000-0000-0000-0000-0000000000f0','00000000-0000-0000-0000-0000000000e1','courier'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','owner'),
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','admin');
create temp table tok (k text primary key, v text);
grant all on tok to public;

-- MFA gate (hosted default: enforced)
select t.as_claims('00000000-0000-0000-0000-0000000000a1', '{"aal":"aal1","email":"owner@merchant.test"}');
select t.throws($$select public.create_invitation('10000000-0000-0000-0000-00000000000a','new.hire@merchant.test','dispatcher')$$,
                'aal2', 'privileged command requires MFA (aal2) when enforced');
select t.as_claims('00000000-0000-0000-0000-0000000000a1', '{"aal":"aal2","email":"owner@merchant.test"}');
insert into tok values ('hire', public.create_invitation('10000000-0000-0000-0000-00000000000a','New.Hire@merchant.test','dispatcher'));
insert into tok values ('other', public.create_invitation('10000000-0000-0000-0000-00000000000a','other@merchant.test','viewer', 1));
select t.ok((select count(*) from public.invitations)=2, 'owner sees org invitations');
select t.ok(length((select v from tok where k='hire'))=64, 'raw token returned once (64 hex chars)');
reset role;
select t.ok((select count(*) from public.invitations where token_hash = (select v from tok where k='hire'))=0, 'raw token is not stored');
select t.ok((select count(*) from app_private.outbox where topic='invitation.created')=2, 'invitation emits outbox event');

-- admin cannot invite owners; dispatcher cannot invite
select t.as_claims('00000000-0000-0000-0000-0000000000a2', '{"aal":"aal2"}');
select t.throws($$select public.create_invitation('10000000-0000-0000-0000-00000000000a','x@y.test','owner')$$, 'only owners can invite owners', 'admin cannot invite owners');
reset role;

-- acceptance rules
select t.as_claims('00000000-0000-0000-0000-0000000000a4', '{"email":"other@merchant.test"}');
select t.throws(format($$select public.accept_invitation(%L)$$, (select v from tok where k='hire')), 'different email', 'invitation bound to invitee email');
select t.ok((select count(*) from public.invitations)=1, 'invitee sees only own invitation');
reset role;
update public.invitations set created_at = now() - interval '3 days', expires_at = now() - interval '1 day' where email='other@merchant.test';
select t.as_claims('00000000-0000-0000-0000-0000000000a4', '{"email":"other@merchant.test"}');
select t.throws(format($$select public.accept_invitation(%L)$$, (select v from tok where k='other')), 'invitation expired', 'expired invitation rejected');
reset role;
select t.as_claims('00000000-0000-0000-0000-0000000000a3', '{"email":"new.hire@merchant.test"}');
select t.ok(public.accept_invitation((select v from tok where k='hire'))='10000000-0000-0000-0000-00000000000a', 'invitee accepts invitation');
select t.throws(format($$select public.accept_invitation(%L)$$, (select v from tok where k='hire')), 'invitation not valid', 'invitation is single-use');
select t.ok((select array_agg(persona) from public.my_workspaces())=array['merchant','customer'], 'workspaces: merchant + customer');
reset role;
select t.ok((select role from public.organization_memberships where user_id='00000000-0000-0000-0000-0000000000a3')='dispatcher', 'membership created with invited role');
select t.ok(exists(select 1 from public.audit_events where action='invitation.accepted'), 'acceptance audited');

-- membership admin
select t.as_claims('00000000-0000-0000-0000-0000000000a2', '{"aal":"aal2"}');
select t.throws($$select public.set_member_role('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a1','viewer')$$, 'only owners can manage owners', 'admin cannot change an owner');
select public.set_member_status('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a3','suspended','policy violation');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000a3');
select t.ok((select count(*) from public.delivery_orders)=0 and (select count(*) from public.organizations)=0, 'suspended member loses org access');
select t.ok((select array_agg(persona) from public.my_workspaces())=array['customer'], 'suspended membership removed from workspaces');
reset role;
select t.as_claims('00000000-0000-0000-0000-0000000000a2', '{"aal":"aal2"}');
select t.throws($$select public.set_member_status('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a2','suspended','self test')$$, 'own membership', 'cannot suspend self');
select public.set_member_status('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-0000000000a3','active','appeal approved');
reset role;
select t.ok((select count(*) from public.audit_events where action like 'membership.status.%')=2, 'status changes audited with reason');

-- platform account suspension
select t.as_claims('00000000-0000-0000-0000-0000000000f1', '{"aal":"aal2"}');
select public.set_account_status('00000000-0000-0000-0000-0000000000a1','suspended','chargeback fraud review');
select t.ok((select count(*) from public.audit_events where action='account.status.suspended' and organization_id is null)=1, 'HQ sees platform-level audit');
reset role;
select t.as_claims('00000000-0000-0000-0000-0000000000a1', '{"aal":"aal2"}');
select t.ok((select count(*) from public.organizations)=0, 'suspended account loses all tenant access');
select t.throws($$select public.create_invitation('10000000-0000-0000-0000-00000000000a','z@y.test','viewer')$$, 'only owners and admins', 'suspended account cannot run commands');
select t.ok((select array_agg(enabled) from public.my_workspaces())=array[false], 'suspended account has no enabled workspace');
reset role;
select t.as_claims('00000000-0000-0000-0000-0000000000f2', '{"aal":"aal2"}');
select t.throws($$select public.set_account_status('00000000-0000-0000-0000-0000000000a1','active','dispatcher attempt')$$, 'platform staff only', 'dispatcher cannot change account status');
select t.ok((select array_agg(persona) from public.my_workspaces())=array['operations','customer'], 'platform dispatcher persona = operations');
reset role;
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.ok((select array_agg(persona) from public.my_workspaces())=array['courier','customer'], 'courier persona');
reset role;

-- profile & onboarding
select t.as_user('00000000-0000-0000-0000-0000000000e1');
select t.throws($$select public.complete_onboarding()$$, 'display name and phone required', 'onboarding requires profile completion');
select public.update_my_profile('Eve Courier', '+1 210 555 0100', '{"sms": true, "admin": true}');
select public.complete_onboarding();
select t.ok((select onboarding_completed_at is not null and notification_prefs->>'sms'='true' and not notification_prefs ? 'admin'
             from public.profiles), 'profile updated, unknown preference keys ignored, onboarding complete');
reset role;

-- outbox worker contract
select app_private.outbox_claim(10);
select app_private.outbox_fail(id, 'smtp sandbox down') from app_private.outbox where topic='invitation.created';
select t.ok((select bool_and(status='pending' and attempts=1 and next_attempt_at > now()) from app_private.outbox), 'failed outbox item rescheduled with backoff');
update app_private.outbox set attempts = max_attempts - 1, next_attempt_at = now();
select app_private.outbox_claim(10);
select app_private.outbox_fail(id, 'still down') from app_private.outbox;
select t.ok((select bool_and(status='dead') from app_private.outbox), 'outbox item dead-lettered at max attempts');
select t.throws($$set role authenticated; select app_private.outbox_claim(1)$$, '42501', 'clients cannot drive the outbox');
reset role;
