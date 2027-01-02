export const TEAM = {
  fleet: { roles: ["courier", "admin"], title: "Invite drivers & admins" },
} as const;
export type TeamPersona = keyof typeof TEAM;
