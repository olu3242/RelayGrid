import { randomUUID } from "node:crypto";

/**
 * B33 structured logging: one JSON object per line on stdout/stderr (any log drain can ingest it; no paid
 * observability is required). Secrets and PII are redacted by key before anything is written.
 */
export type Level = "debug" | "info" | "warn" | "error";
const REDACT = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|phone|email|address|recipient/i;
const CORRELATION = /^[A-Za-z0-9._-]{8,80}$/;

export function redact(v: unknown, depth = 0): unknown {
  if (depth > 4 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, REDACT.test(k) ? "[redacted]" : redact(x, depth + 1)]));
}

export function correlationId(incoming?: string | null): string {
  return incoming && CORRELATION.test(incoming) ? incoming : randomUUID();
}

export function logLine(level: Level, msg: string, fields: Record<string, unknown> = {}, write: (s: string) => void = level === "error" || level === "warn" ? console.error : console.log) {
  const line = JSON.stringify({ at: new Date().toISOString(), level, msg, service: process.env.SERVICE_NAME ?? "relaygrid", ...(redact(fields) as object) });
  write(line);
  return line;
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => (process.env.LOG_LEVEL === "debug" ? logLine("debug", m, f) : ""),
  info: (m: string, f?: Record<string, unknown>) => logLine("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => logLine("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => logLine("error", m, f),
  child: (base: Record<string, unknown>) => ({
    info: (m: string, f?: Record<string, unknown>) => logLine("info", m, { ...base, ...f }),
    warn: (m: string, f?: Record<string, unknown>) => logLine("warn", m, { ...base, ...f }),
    error: (m: string, f?: Record<string, unknown>) => logLine("error", m, { ...base, ...f }),
  }),
};
