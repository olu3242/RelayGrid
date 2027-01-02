import Link from "next/link";
import { asUser } from "@/server/auth";
import { modelFromEnv } from "@/server/adapters/inference";
import type { Features } from "@/server/connection-settings";
import { myWorkspaces } from "@/server/workspaces";
import { allowed, READY } from "@/server/services/assistant";
import { Badge, Button, Card, Flash, PageHeader, when } from "../../_ui/ui";
import { ask, clear } from "./actions";

export const maxDuration = 120;                                                  // a free question may take several look-ups

/** Questions about the day. The ready-made ones read the records directly; free ones use the AI model once it is switched on. */
export default async function Assistant({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const d = await asUser(async (q) => ({
    role: (await myWorkspaces(q)).find((w) => w.organization_kind === "platform" && w.enabled)?.role ?? "",
    on: (await q<{ f: Features }>("select public.features_on() f"))[0]!.f.ai_assistant,
    waiting: (await q<{ n: number }>("select count(*)::int n from public.agent_actions where status = 'pending' and expires_at > now() and kind <> 'briefing'"))[0]!.n,
    talk: (await q<{ id: string; role: string; body: string; looked_at: string[]; ai: boolean; created_at: Date }>(
      "select id::text, role, body, looked_at, ai, created_at from public.assistant_messages where user_id = auth.uid() and created_at > now() - interval '30 days' order by id desc limit 30")).reverse(),
  }));
  const names = new Set(allowed(d.role).map((t) => t.name)), ready = READY.filter((r) => names.has(r.tool)), free = d.on && !!modelFromEnv().client;
  return (
    <>
      <PageHeader title="Assistant" subtitle="Ask about today’s work. It answers from your own records and never changes anything.">
        {d.waiting > 0 && <Link href="/app/agents#waiting" className="rounded-lg border border-cloud/20 px-3 py-1.5 text-sm font-semibold hover:bg-cloud/10">{d.waiting} suggestion{d.waiting === 1 ? "" : "s"} waiting</Link>}
      </PageHeader>
      {(sp.error || d.talk.length === 0) && <Flash sp={sp} />}
      <div className="mx-auto grid max-w-3xl gap-4">
        <Card>
          <form action={ask} aria-label="Ready-made questions" className="flex flex-wrap gap-2">{ready.map((r) => <Button key={r.key} variant="ghost" name="ready" value={r.key} className="min-h-11">{r.ask}</Button>)}</form>
          {free ? <form action={ask} className="mt-4 flex flex-wrap items-end gap-3 border-t border-cloud/10 pt-4">
            <label className="min-w-60! flex-1">Your question<textarea name="question" rows={2} required minLength={3} maxLength={1000} placeholder="Which shop had the most late orders today?" /></label><Button className="min-h-11">Ask</Button></form>
            : <p className="mt-4 border-t border-cloud/10 pt-4 text-sm text-quiet">These answers come straight from the records. Free questions start when the AI model is connected and switched on. <Link href="/app/agents" className="text-accent underline underline-offset-4">See what is missing</Link></p>}
          {free && <p className="mt-3 text-xs text-quiet">Your question and the figures it looks up go to the AI company. Courier names are replaced first. Do not type names or phone numbers of recipients.</p>}
        </Card>
        {d.talk.length > 0 && <ol className="grid gap-3" aria-label="Conversation">{d.talk.map((m, i) => (
          <li key={m.id} id={i === d.talk.length - 1 ? "latest" : undefined} className={m.role === "user" ? "ml-auto max-w-[85%] scroll-mt-28" : "max-w-full scroll-mt-28"}>
            <div className={`rounded-2xl px-4 py-3 text-sm break-words whitespace-pre-wrap ${m.role === "user" ? "bg-accent/12 text-cloud" : "card glass"}`}><span className="sr-only">{m.role === "user" ? "You: " : "Assistant: "}</span>{m.body}
              {m.role !== "user" && <p className="mt-3 flex flex-wrap items-center gap-2 border-t border-cloud/10 pt-2 text-xs text-quiet">{m.ai ? <Badge tone="info">Written by AI, check it</Badge> : <Badge tone="good">From the records</Badge>}
                {m.looked_at.length > 0 && <span>Looked at: {[...new Set(m.looked_at)].join(", ")}</span>}<span>{when(m.created_at)}</span></p>}</div>
          </li>))}</ol>}
        {d.talk.length > 0 && <form action={clear}><Button variant="ghost">Delete this conversation</Button><span className="ml-3 text-xs text-quiet">Only you can see it. It is deleted after 30 days.</span></form>}
      </div>
    </>
  );
}
