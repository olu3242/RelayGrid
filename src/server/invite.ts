/** Invitation links. The link only carries the one-time code into the join page: the database still checks the signed-in email. */
export const INVITE_COOKIE = "rg_invite";
export const INVITE_CODE = /^[0-9a-f]{64}$/;
const site = () => (process.env.AUTH_SITE_URL ?? "").replace(/\/+$/, "");
export const inviteLink = (token: string) => `${site()}/join/${token}`;
export const trackingUrl = (token: string) => `${site()}/track/${token}`;
