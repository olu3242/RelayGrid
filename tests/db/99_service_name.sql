-- Nothing people read says the old name; the founder's choice of 2027-01-02.
\ir _helpers.sql
select t.ok((select count(*) = 0 from pg_proc where pronamespace in ('public'::regnamespace, 'app_private'::regnamespace) and prosrc like '%RelayGrid%'), 'name: no database function writes the old name');
select t.ok((select count(*) = 0 from (select distinct on (code, channel) * from public.notification_templates where active order by code, channel, version desc) l
  where coalesce(subject, '') || body like '%RelayGrid%'), 'name: every message in use says Ziplogistics');
select t.ok((select count(*) = 4 from public.notification_templates where coalesce(subject, '') || body like '%Ziplogistics%' and version = 2), 'name: four messages got a second version');
