export const TEAM = {
  hq: { roles: ["courier", "dispatcher", "finance", "admin"], title: "Invite couriers & staff" },
  fleet: { roles: ["courier", "admin"], title: "Invite drivers & admins" },
} as const;
export type TeamPersona = keyof typeof TEAM;
