import { redirect } from "next/navigation";
import { asUser } from "@/server/auth";
import { myWorkspaces, navFor } from "@/server/workspaces";

export default async function AppHome() {
  const ws = await asUser((q) => myWorkspaces(q));
  const first = navFor(ws)[0];
  redirect(first?.href ?? "/app/customer");
}
