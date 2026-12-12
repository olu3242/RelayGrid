select (select count(*) from public.pilot_events where org=f.org and action='settle') settlement_events,
 (select count(*) from public.pilot_journal where org=f.org) journal_rows,
 (select count(*) from relay_pilot.reservations where org=f.org) remaining_reservations,
 exists(select from public.pilot_journal where org=f.org and job=f.a and seq=7 and debit=1237
  and courier=865 and operator_share=222 and platform=150) balanced
from rg_race.fixture f;
