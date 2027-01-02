import { toChicagoLocal } from "@/lib/time";
import type { Q } from "@/server/db";

export type WorkKind = "courier" | "dispatch";
export interface MyWork { open: { since: Date | null; until: Date } | null; /** hours published, but nobody pressed start */ planned: boolean; routes: number; weekHours: number; /** why dispatch ended the last turn, when it did */ endedFor: string | null; suggest: string }

/** The signed-in person's own turn. Row rules let staff read everyone's, so each query names the reader. */
export async function myWork(q: Q, kind: WorkKind): Promise<MyWork> {
  const [r] = await q<{ since: Date | null; until: Date | null; planned: Date | null; routes: number; hours: string; ended_for: string | null }>(
    `select s.started_at since, s.planned_end until,
            case when $1 = 'courier' then (select upper(a.during) from public.courier_availability a where a.courier_user_id = me.id and a.during @> now()) end planned,
            case when $1 = 'courier' then (select count(*)::int from public.routes r where r.courier_user_id = me.id and r.status in ('assigned','in_progress')) else 0 end routes,
            (select round(coalesce(sum(extract(epoch from least(coalesce(w.ended_at, now()), w.planned_end, now()) - w.started_at)) / 3600, 0), 1) from public.work_sessions w where w.user_id = me.id and w.kind = $1 and w.started_at > now() - interval '7 days') hours,
            (select case when w.ended_by is distinct from me.id and w.ended_by is not null and w.ended_at > now() - interval '24 hours' then w.end_note end from public.work_sessions w where w.user_id = me.id and w.kind = $1 order by w.started_at desc limit 1) ended_for
       from (select (select auth.uid()) id) me left join public.work_sessions s on s.user_id = me.id and s.kind = $1 and s.ended_at is null and s.planned_end > now()`, [kind]);
  const until = r?.until ?? r?.planned ?? null, half = 1800e3;
  return { open: until ? { since: r!.since, until } : null, planned: !!r && !r.since && !!r.planned, routes: r?.routes ?? 0, weekHours: Number(r?.hours ?? 0), endedFor: until ? null : r?.ended_for ?? null,
    suggest: toChicagoLocal(until ?? new Date(Math.ceil((Date.now() + 4 * 3600e3) / half) * half)).slice(11) };
}
