-- Only a staging administrator can provision challenges. Never store the raw code.
create table relay_pilot.setup_challenges(
 user_id uuid primary key references auth.users(id) on delete cascade,
 email text not null,
 digest bytea unique not null,
 expires_at timestamptz not null,
 accepted_at timestamptz
);
revoke all on relay_pilot.setup_challenges from public,anon,authenticated;
create function public.accept_pilot_invite(code text, new_password text)
returns boolean language plpgsql security definer set search_path='' as $$
declare c relay_pilot.setup_challenges;
begin
 if code is null or code !~ '^[0-9a-f]{64}$' or new_password is null
    or length(new_password)<14 or octet_length(new_password)>72 then return false; end if;
 select * into c from relay_pilot.setup_challenges where digest=extensions.digest(code,'sha256')
  and accepted_at is null and expires_at>clock_timestamp() for update;
 if not found then return false; end if;
 update auth.users set encrypted_password=extensions.crypt(new_password,extensions.gen_salt('bf',11)),
  email_confirmed_at=clock_timestamp(),confirmation_token='',updated_at=clock_timestamp()
 where id=c.user_id and email=c.email and email_confirmed_at is null and deleted_at is null;
 if not found then return false; end if;
 update auth.identities set identity_data=identity_data||'{"email_verified":true}'::jsonb,updated_at=clock_timestamp()
 where user_id=c.user_id and provider='email';
 update relay_pilot.setup_challenges set accepted_at=clock_timestamp() where user_id=c.user_id;
 return true;
end $$;
revoke all on function public.accept_pilot_invite(text,text) from public,authenticated;
grant execute on function public.accept_pilot_invite(text,text) to anon;
