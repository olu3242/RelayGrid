import { WorkspaceGuard } from "../workspace-guard";

export const dynamic = "force-dynamic";

export default function Layout({ children }: { children: React.ReactNode }) {
  return <WorkspaceGuard route="/app/workflows">{children}</WorkspaceGuard>;
}
