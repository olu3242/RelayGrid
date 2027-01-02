/** What is done and what comes next for a business or person HQ is bringing in. Pure: the database decides what is allowed. */
export interface BoardRow {
  kind: "merchant" | "fleet" | "enterprise" | "person"; role: string; org: string; org_name: string; user_id: string | null; person: string | null; email: string | null;
  invitation: string | null; link_until: string | null; verification: string | null; two_step: boolean | null; since: string;
  courier: { status: string; documents: string; insurance: string; expires: string | null; screening: string | null } | null;
}
export type NextAction = "link" | "check" | "review" | "activate" | "wait";
export interface Progress { steps: { label: string; done: boolean }[]; next: string; action: NextAction }

const day = (s: string) => new Date(s).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });

/** `today` is the date in San Antonio (YYYY-MM-DD), the calendar the expiry dates are written in. */
export function progress(r: BoardRow, now: Date, today: string): Progress {
  const expired = !!r.link_until && new Date(r.link_until) <= now;
  const link = expired ? "The link has expired. Make a new one and send it." : r.link_until ? `Waiting for them to open the link (works until ${day(r.link_until)}).` : "There is no working link. Make one and send it.";
  if (r.kind !== "person") {
    const joined = !!r.person, checked = r.verification === "verified";
    return { steps: [{ label: "Invited", done: joined || !!r.invitation }, { label: "Owner joined", done: joined }, { label: "Business checked", done: checked }],
      // either can come first: HQ may check the registration while the owner has not joined yet
      next: !joined ? link : "Check the business and record what you saw.", action: joined ? "check" : "link" };
  }
  if (r.role !== "courier") return r.user_id
    ? { steps: [{ label: "Invited", done: true }, { label: "Joined", done: true }, { label: "Two-factor sign-in", done: false }], next: "They turn on two-factor sign-in under Account. Until then protected actions are refused.", action: "wait" }
    : { steps: [{ label: "Invited", done: true }, { label: "Joined", done: false }], next: link, action: "link" };
  const c = r.courier, current = !c?.expires || c.expires >= today;
  const reviewed = !!c && c.documents === "verified" && c.insurance === "verified" && current;
  const steps = [{ label: "Invited", done: true }, { label: "Joined", done: !!r.user_id }, { label: "Vehicle saved", done: !!c }, { label: "Documents checked", done: reviewed }, { label: "Active", done: c?.status === "active" }];
  if (!r.user_id) return { steps, next: link, action: "link" };
  if (!c) return { steps, next: "They save their vehicle and start address on the Courier page.", action: "wait" };
  if (!reviewed) return { steps, next: current ? "Look at their documents and insurance, then record what you saw." : "Their documents have expired. Look at the new ones and record them.", action: "review" };
  if (c.status === "active") return { steps, next: `Their documents expire on ${c.expires}. Ask for new ones.`, action: "review" };
  return { steps, next: c.status === "onboarding" ? "Everything is checked. Activate them to receive offers." : `They are ${c.status}. Activate them when they return.`, action: "activate" };
}

/** The choices on the page. `org` says where the person belongs: a new business, Ziplogistics itself, or an existing partner. */
export const ADD = {
  merchant: { label: "Merchant", org: "new", what: "A shop that books deliveries. The owner gets the link and can invite their own team." },
  fleet: { label: "Fleet partner", org: "new", what: "A delivery company with its own drivers and vehicles. The owner gets the link." },
  courier: { label: "Courier", org: "hq", what: "Drives for Ziplogistics. They save their vehicle, you check their documents, then you activate them." },
  dispatcher: { label: "Dispatcher", org: "hq", what: "Plans routes and handles problems during the day. No access to money or settings." },
  finance: { label: "Finance", org: "hq", what: "Invoices, courier pay and reports. Cannot plan routes." },
  admin: { label: "Administrator", org: "hq", what: "Can do almost everything you can, including inviting people. Give this to very few people." },
  merchant_team: { label: "Merchant's staff", org: "merchant", what: "Someone who works at a shop you already added." },
  fleet_team: { label: "Fleet's driver", org: "fleet", what: "A driver or administrator of a fleet partner you already added." },
} as const;
export type AddKey = keyof typeof ADD;
export const TEAM_ROLES: Record<"merchant_team" | "fleet_team", [string, string][]> = {
  merchant_team: [["dispatcher", "Books deliveries"], ["finance", "Sees invoices"], ["viewer", "Only looks"], ["admin", "Administrator"]],
  fleet_team: [["courier", "Driver"], ["admin", "Administrator"]],
};
