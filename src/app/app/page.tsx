import { redirect } from "next/navigation";
import { asUser } from "@/server/auth";
import { myWorkspaces, navFor } from "@/server/workspaces";

export default async function AppHome() {
  const ws = await asUser((q) => myWorkspaces(q));
  const first = navFor(ws)[0];
  // Only disabled workspaces (e.g. territory operator under D-003): explain instead of falling into another persona.
  if (!ws.some((w) => w.enabled && w.organization_id) && ws.some((w) => !w.enabled)) redirect("/app/disabled");
  redirect(first?.href ?? "/app/customer");
}
