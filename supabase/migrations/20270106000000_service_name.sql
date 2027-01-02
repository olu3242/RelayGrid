-- The service is called Ziplogistics in everything people read. Names used by software (headers, settings, roles) do not change.
-- Messages already sent keep the name they were sent with.

create function pg_temp.rename_service(p_fn regprocedure) returns void language plpgsql as $$
declare d text := pg_get_functiondef(p_fn);
begin
  if position('RelayGrid' in d) = 0 then raise exception 'rename of %: the old name is not there', p_fn; end if;
  execute replace(d, 'RelayGrid', 'Ziplogistics');
end; $$;
select pg_temp.rename_service('public.declare_founder_unavailable(timestamptz,text,boolean)');
select pg_temp.rename_service('public.respond_support_request(uuid,text,boolean)');
select pg_temp.rename_service('app_private.return_decision(uuid,text,text)');

-- templates are never edited: the next version carries the new name
insert into public.notification_templates (code, version, channel, category, subject, body, urgent, active)
select code, version + 1, channel, category, replace(subject, 'RelayGrid', 'Ziplogistics'), replace(body, 'RelayGrid', 'Ziplogistics'), urgent, true
from (select distinct on (code, channel) * from public.notification_templates where active order by code, channel, version desc) t
where coalesce(subject, '') || body like '%RelayGrid%';
