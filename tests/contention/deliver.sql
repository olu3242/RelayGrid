do $$
declare f rg_race.fixture;
begin
 select * into strict f from rg_race.fixture;
 if (select count(*) from relay_pilot.reservations where org=f.org)<>1
   or not exists(select from relay_pilot.reservations where org=f.org and job=f.a and driver=f.courier)
   or (select count(*) from public.pilot_events where org=f.org and job=f.b)<>3
 then raise exception 'assignment collision'; end if;
 perform set_config('request.jwt.claim.sub',f.courier::text,true);
 set local role authenticated;
 perform public.pilot_step(f.org,f.a,4,'pickup','{"proof":"pickup01"}');
 perform public.pilot_step(f.org,f.a,5,'deliver','{"proof":"deliver01"}');
 reset role;
end $$;
