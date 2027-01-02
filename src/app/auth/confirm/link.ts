export const LINK = {
  signup: { title: "Confirm your email", text: "Press the button to confirm this address and sign in.", button: "Confirm my email" },
  invite: { title: "Accept your invitation", text: "Press the button, then choose a password.", button: "Accept invitation" },
  recovery: { title: "Reset your password", text: "Press the button, then choose a new password.", button: "Choose a new password" },
} as const;
export type LinkType = keyof typeof LINK;

/** The one-time code and purpose of an emailed link, or null when it is not one of ours. */
export function readLink(hash: unknown, type: unknown): { hash: string; type: LinkType } | null {
  if (typeof hash !== "string" || !/^[A-Za-z0-9_-]{10,200}$/.test(hash) || typeof type !== "string" || !Object.hasOwn(LINK, type)) return null;
  return { hash, type: type as LinkType };
}
