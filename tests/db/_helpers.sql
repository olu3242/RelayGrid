-- Shared assertion helpers (included via \ir).
set search_path = public, extensions;
create schema t;
create function t.ok(cond boolean, label text) returns void language plpgsql as $$
begin
  if cond is not true then raise exception 'FAIL: %', label; end if;
  raise notice 'ok - %', label;
end $$;
grant usage on schema t to public; grant execute on function t.ok(boolean,text) to public;

create function t.as_user(u uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(u::text,''), false);
  execute 'set role ' || case when u is null then 'anon' else 'authenticated' end;
end $$;

-- t.throws: run statement, require an error whose SQLSTATE (or message substring) matches.
create function t.throws(stmt text, expect text, label text) returns void language plpgsql as $$
begin
  begin
    execute stmt;
  exception when others then
    if sqlstate = expect or position(expect in sqlerrm) > 0 then
      raise notice 'ok - %', label; return;
    end if;
    raise exception 'FAIL: % (got % %)', label, sqlstate, sqlerrm;
  end;
  raise exception 'FAIL: % (no error)', label;
end $$;
grant execute on function t.throws(text,text,text) to public;
-- t.as_claims: authenticated user with extra JWT claims (e.g. aal).
create function t.as_claims(u uuid, claims jsonb) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', (claims || jsonb_build_object('sub', u))::text, false);
  perform t.as_user(u);
end $$;
grant execute on function t.as_claims(uuid,jsonb) to public;
-- t.as_service: trusted server path (no JWT), optional asserted actor.
create function t.as_service(actor uuid default null) returns void language plpgsql as $$
begin
  execute 'reset role';
  perform set_config('request.jwt.claim.sub', '', false);
  perform set_config('request.jwt.claims', '', false);
  perform set_config('app.actor_user_id', coalesce(actor::text, ''), false);
end $$;
grant execute on function t.as_service(uuid) to public;
