import { asUser } from "./auth";
import { myWorkspaces } from "./workspaces";

/** Server-side role gate for actions that use the trusted service path (the RPCs re-check independently). */
export async function requirePlatformRole(roles: string[]): Promise<string> {
  return asUser(async (q, s) => {
    const ws = await myWorkspaces(q);
    if (!ws.some((w) => w.organization_kind === "platform" && w.enabled && roles.includes(w.role ?? ""))) throw new Error("You do not have permission to do that.");
    return s.sub;
  });
}

/** The signed-in person and their role in the platform organization. */
export async function platformRole(): Promise<{ user: string; role: string }> {
  return asUser(async (q, s) => {
    const w = (await myWorkspaces(q)).find((x) => x.organization_kind === "platform" && x.enabled && ["owner", "admin", "dispatcher", "finance"].includes(x.role ?? ""));
    if (!w) throw new Error("You do not have permission to do that.");
    return { user: s.sub, role: w.role! };
  });
}
