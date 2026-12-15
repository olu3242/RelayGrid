import { asUser } from "@/server/auth";
import { myWorkspaces, routeAllowed } from "@/server/workspaces";

/**
 * Workspace route guard (L18). Each persona route has its own layout that renders this with its route. Guards in the shared
 * /app layout (or a template there) only ran on full page loads: on client-side navigation App Router fetches just the
 * segments that change, so only a per-route layout is rendered on the server for every way of reaching the route (B48).
 * Data is RLS-scoped regardless; this is the presentation layer of the same rule.
 */
export async function WorkspaceGuard({ route, children }: { route: string; children: React.ReactNode }) {
  const allowed = await asUser(async (q) => routeAllowed(await myWorkspaces(q), route));
  return allowed ? children : (
    <div role="alert" className="glass max-w-xl rounded-2xl p-6">
      <h1 className="font-display text-2xl font-semibold">This workspace is not available to you</h1>
      <p className="mt-2 text-sm text-cloud/70">This workspace belongs to a role you do not hold. Use the navigation to open your own workspaces.</p>
    </div>);
}
