/** Append a flash param to the query, keeping any #fragment last (a param after `#` never reaches the server). */
export function withFlash(path: string, key: "ok" | "error", value: string): string {
  const i = path.indexOf("#");
  const [base, frag] = i < 0 ? [path, ""] : [path.slice(0, i), path.slice(i)];
  return `${base}${base.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}${frag}`;
}
