-- B51 lint: every foreign key in public and app_private has an index whose leading columns are exactly its columns.
\ir _helpers.sql
create temp table unindexed as
select c.conrelid::regclass::text as tbl, c.conname
  from pg_constraint c
 where c.contype = 'f' and c.connamespace in ('public'::regnamespace, 'app_private'::regnamespace)
   and not exists (select 1 from pg_index i where i.indrelid = c.conrelid
         and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] @> c.conkey
         and (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] <@ c.conkey);
grant all on unindexed to public;
select t.ok((select count(*) from unindexed) = 0,
  'B51: every foreign key has a supporting index (missing: ' || coalesce((select string_agg(tbl || '.' || conname, ', ') from unindexed), 'none') || ')');
select t.ok((select count(*) from pg_constraint where contype = 'f' and connamespace = 'public'::regnamespace) >= 45, 'B51: the lint inspected the schema''s foreign keys');
