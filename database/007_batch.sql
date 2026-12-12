-- Each ticket is the existing idempotency key. A failed row aborts the whole call.
create function public.pilot_batch(tenant uuid, items jsonb) returns integer
language plpgsql security invoker set search_path='' as $$
declare item jsonb;
begin
 if not exists(select from public.organization_memberships where organization_id=tenant
     and user_id=auth.uid() and role='merchant') then raise exception 'merchant required'; end if;
 if jsonb_typeof(items) is distinct from 'array' or length(items::text)>16000 then raise exception 'invalid batch'; end if;
 if jsonb_array_length(items) not between 2 and 20 or
   (select count(distinct (value->>'ticket')::uuid) from jsonb_array_elements(items))<>jsonb_array_length(items)
   then raise exception 'invalid batch'; end if;
 for item in select value from jsonb_array_elements(items) order by (value->>'ticket')::uuid loop
   perform public.pilot_step(tenant,(item->>'ticket')::uuid,0,'create',item-'ticket');
 end loop;
 return jsonb_array_length(items);
end $$;
revoke all on function public.pilot_batch(uuid,jsonb) from public,anon;
grant execute on function public.pilot_batch(uuid,jsonb) to authenticated;
