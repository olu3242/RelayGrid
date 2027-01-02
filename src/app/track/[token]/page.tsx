import { StopPicture } from "../../_ui/stop-picture";
import { withAnon } from "@/server/db";
import { clientAddress, hit, requestHeaders } from "@/server/rate-limit";
import { Button, Flash, StatusBadge, when } from "../../_ui/ui";
import { Logo } from "../../_ui/logo";
import { feedback, leaveNote, stopUpdates } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Track your delivery", robots: { index: false } };

type T = { reference: string; merchant: string; status: string; window_start: string | null; window_end: string | null; dropoff_area: string; timeline: { status: string; at: string }[]; feedback_open: boolean; note_open: boolean; note_left: boolean; updates_on: boolean; photo: boolean; late_eta: string | null; arrival: { at: string; stops_before: number } | null; changed: boolean };

export default async function Track({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { token } = await params;
  const sp = await searchParams;
  // B41: per-client limit on lookups (valid or not), so tokens cannot be enumerated
  const limited = !(await hit("tracking_ip", clientAddress(await requestHeaders()))).allowed;
  const t = !limited && /^[0-9a-f]{48}$/.test(token) ? (await withAnon((q) => q<{ t: T | null }>("select public.get_tracking($1) t", [token])))[0]?.t ?? null : null;
  return (
    <main className="grid-bg grid min-h-dvh place-items-center px-4 py-10">
      <div className="glass w-full max-w-lg rounded-2xl p-6">
        <Logo />
        {limited ? <p role="status" className="mt-6 text-sm text-soft">Too many tracking lookups from this connection. Try again in a few minutes.</p>
          : !t ? <p className="mt-6 text-sm text-soft">This tracking link is invalid, expired or was revoked.</p> : (
          <>
            <h1 className="font-display mt-4 text-2xl font-semibold">Delivery from {t.merchant}</h1>
            <div className="mt-2 flex items-center gap-2 text-sm text-quiet"><StopPicture kind={["delivered", "picked_up", "in_transit", "arrived_dropoff", "settlement_pending", "settled", "closed"].includes(t.status) ? "dropoff" : "pickup"} />Ref {t.reference} · to {t.dropoff_area} <StatusBadge s={t.status} /></div>
            {t.window_end && <p className="mt-2 text-sm">Expected by <b>{when(t.window_end)}</b></p>}
            {t.arrival && !t.late_eta && <p role="status" className="mt-2 text-sm text-accent">Arriving around <b>{when(t.arrival.at)}</b>, {t.arrival.stops_before === 0 ? "you are next" : `${t.arrival.stops_before} stop${t.arrival.stops_before === 1 ? "" : "s"} before you`}.</p>}
            {t.changed && <p role="status" className="mt-2 text-sm text-warn">Your parcel is changing to another courier and stays on its way.</p>}
            {t.late_eta && <p role="status" className="mt-2 text-sm text-warn">Running late. Now expected around <b>{when(t.late_eta)}</b>.</p>}
            {t.photo && <figure className="mt-5">
              {/* eslint-disable-next-line @next/next/no-img-element -- private bytes: the image optimizer must never cache them */}
              <img src={`/track/${token}/photo`} alt="Your parcel at the door" className="max-h-96 w-full rounded-xl border border-cloud/10 bg-cloud/5 object-contain" /><figcaption className="mt-2 flex items-center gap-2 text-xs text-quiet"><StopPicture kind="dropoff" />Photo taken by the courier at drop-off</figcaption></figure>}
            <ol className="mt-6 space-y-3 border-l border-cloud/15 pl-4">
              {t.timeline.map((e, i) => <li key={i} className="text-sm"><span className="mr-2 inline-block h-2 w-2 -translate-x-[21px] rounded-full bg-accent" />{e.status.replaceAll("_", " ")} <span className="text-quiet">· {when(e.at)}</span></li>)}
            </ol>
            <div className="mt-6"><Flash sp={sp} /></div>
            {t.note_open && (
              <form action={leaveNote} className="mt-2 grid gap-2">
                <input type="hidden" name="token" value={token} />
                <label>Note for the courier<textarea name="note" required minLength={3} maxLength={300} rows={2} placeholder="Gate code, where to leave it…" /></label>
                {t.note_left && <p className="text-xs text-quiet">A note was already left. A new one replaces it.</p>}
                <Button>Send note</Button>
              </form>
            )}
            {t.updates_on && <form action={stopUpdates} className="mt-4 border-t border-cloud/10 pt-4"><input type="hidden" name="token" value={token} />
              <p className="mb-2 text-sm text-soft">You get updates about this delivery by email or text.</p><Button variant="ghost">Stop these messages</Button></form>}
            {t.feedback_open && (
              <form action={feedback} className="mt-2 grid gap-2">
                <input type="hidden" name="token" value={token} />
                <label>How did we do?<select name="rating" defaultValue="5">{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{"★".repeat(n)}</option>)}</select></label>
                <label>Comment (optional)<textarea name="comment" maxLength={1000} rows={2} /></label>
                <Button>Send feedback</Button>
              </form>
            )}
          </>
        )}
      </div>
    </main>
  );
}
