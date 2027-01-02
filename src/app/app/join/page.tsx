import { cookieJar } from "@/server/auth";
import { INVITE_CODE, INVITE_COOKIE } from "@/server/invite";
import { Button, Card, Flash, PageHeader } from "../../_ui/ui";
import { acceptInvitation } from "../../actions";

export default async function Join({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams, code = (await cookieJar()).get(INVITE_COOKIE) ?? "";
  return (
    <>
      <PageHeader title="Join your team" subtitle="Accept an invitation to a merchant, a fleet or the Ziplogistics team." />
      <Flash sp={sp} />
      <Card title="Accept an invitation" label="recorded">
        <form action={acceptInvitation} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="back" value="/app/join" />
          <label className="min-w-60! flex-1">Invitation code<input name="code" required minLength={16} autoComplete="off" defaultValue={INVITE_CODE.test(code) ? code : ""} /></label>
          <Button>Join organization</Button>
        </form>
        <p className="mt-2 text-xs text-cloud/50">The code works once, only for the email address it was issued to, and only before it expires or is revoked.</p>
      </Card>
    </>
  );
}
