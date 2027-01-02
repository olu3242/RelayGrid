import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PERSONAS, personaOf } from "@/lib/personas";
import { qrCode, totpUri } from "@/lib/qr";
import { navFor, PERSONA_ROUTES } from "@/server/workspaces";

const css = readFileSync("src/app/globals.css", "utf8");
const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((a, c, i) => a + c * [0.2126, 0.7152, 0.0722][i]!, 0);
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m) as [number, number]; return (x + 0.05) / (y + 0.05); };

describe("one colour per persona", () => {
  it("every persona has its own, readable as text on white and under white button text", () => {
    const colours = Object.keys(PERSONAS).map((p) => new RegExp(`\\[data-persona="${p}"\\] \\{ --color-accent: (#[0-9A-F]{6}); \\}`).exec(css)?.[1]);
    expect(new Set(colours).size).toBe(Object.keys(PERSONAS).length);
    for (const c of colours) expect(contrast(c!, "#FFFFFF")).toBeGreaterThan(5.5);
  });
  it("text and status colours read clearly on the white cards and on the page behind them", () => {
    const token = (n: string) => new RegExp(`--color-${n}: ?(#[0-9A-Fa-f]{6})`).exec(css)![1]!;
    for (const n of ["cloud", "soft", "quiet", "signal", "warn", "bad", "info", "accent"]) for (const on of ["carbon", "page"]) expect(contrast(token(n), token(on)), `${n} on ${on}`).toBeGreaterThan(5.5);
  });
  it("the page decides the persona for someone with several; every page has a menu group", () => {
    const ws = (persona: string) => ({ organization_id: "o", organization_name: "O", organization_kind: null, role: "owner", persona, enabled: true });
    const nav = navFor([ws("hq"), ws("courier")]);
    expect(personaOf(nav, "/app/insights/power-bi")).toBe("hq"); expect(personaOf(nav, "/app/courier")).toBe("courier"); expect(personaOf(nav, "/app/account")).toBe("hq"); expect(personaOf([], "/app")).toBeNull();
    for (const p of ["hq", "operations", "finance"]) for (const i of navFor([ws(p)])) expect(Object.values(PERSONAS) as string[], `${p} ${i.href}`).not.toContain(i.group);
    expect(navFor([ws("hq")])).toHaveLength(PERSONA_ROUTES.hq!.length);
  });
});

describe("two-factor set-up", () => {
  it("draws the QR code itself and keeps what must fit in a cookie small", () => {
    const uri = totpUri("JBSWY3DPEHPK3PXP", "a+b@example.test"), q = qrCode(uri);
    expect(uri).toBe("otpauth://totp/Ziplogistics:a%2Bb%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Ziplogistics&algorithm=SHA1&digits=6&period=30");
    expect(q.size).toBeGreaterThan(30); expect(q.path.startsWith("M0 0h1v1h-1z")).toBe(true);        // the corner of a finder square is always dark
    expect(JSON.stringify({ id: "00000000-0000-0000-0000-000000000000", secret: "A".repeat(64) }).length).toBeLessThan(400);
  });
});
