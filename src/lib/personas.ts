/** One colour per kind of user. It always stands next to the name, never alone; the values are --color-accent in globals.css. */
export const PERSONAS = { hq: "Head office", operations: "Operations", finance: "Finance", merchant: "Merchant", courier: "Courier", fleet: "Fleet partner", customer: "Customer" } as const;
export type PersonaKey = keyof typeof PERSONAS;
export const isPersona = (x: string | null | undefined): x is PersonaKey => !!x && Object.hasOwn(PERSONAS, x);

/** Roles that mean one persona wherever they are held. Owner and admin depend on the organization. */
export const personaOfRole = (role: string): PersonaKey | null => ({ courier: "courier", dispatcher: "operations", finance: "finance" } as const)[role as "courier"] ?? null;

/** The persona whose page this is: the first of the person's own that lists it, or else their first. */
export function personaOf(items: { href: string; persona: string }[], path: string): string | null {
  const hit = items.filter((i) => path === i.href || path.startsWith(`${i.href}/`)).sort((a, b) => b.href.length - a.href.length)[0];
  return (hit ?? items[0])?.persona ?? null;
}
