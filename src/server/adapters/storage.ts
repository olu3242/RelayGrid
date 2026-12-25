import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";

/**
 * B26 evidence storage abstraction. Bytes live behind an EvidenceStore; the database keeps the authoritative record
 * (evidence_objects: hash, size, type, retention, legal hold) and the access log. Keys are always
 * evidence/<org>/<order>/<kind>-<sha16>.<ext> so the DB path check (D-019, record_custody_event) keeps holding.
 *
 *  local     filesystem under EVIDENCE_DIR (development / single-node pilot)
 *  supabase  private Supabase Storage bucket over REST, service key server-only (contract-tested with mocks;
 *            hosted verification BLOCKED_EXTERNAL until a staging project is authorized)
 *  s3        optional, NOT_IMPLEMENTED (no paid accounts are created in this program)
 */
export const EVIDENCE_TYPES = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" } as const;
export type EvidenceType = keyof typeof EVIDENCE_TYPES;
export const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

export interface StoredObject { key: string; sha256: string; size: number; contentType: EvidenceType }
export interface EvidenceStore {
  readonly backend: "local" | "supabase" | "s3";
  put(key: string, bytes: Buffer, contentType: EvidenceType): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
}

export class EvidenceValidationError extends Error {}

/** Magic-byte sniffing: the declared type must match the bytes (a renamed executable is refused). */
export function sniffType(b: Buffer): EvidenceType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp" && /^(heic|heix|mif1|msf1|hevc)$/.test(b.toString("ascii", 8, 12))) return "image/heic";
  return null;
}

export function validateEvidence(bytes: Buffer, declaredType: string, expectedSha256?: string): { sha256: string; contentType: EvidenceType } {
  if (!(declaredType in EVIDENCE_TYPES)) throw new EvidenceValidationError("Photo must be JPEG, PNG, WebP or HEIC.");
  if (bytes.length === 0) throw new EvidenceValidationError("Empty upload.");
  if (bytes.length > MAX_EVIDENCE_BYTES) throw new EvidenceValidationError("Photo must be under 10 MB.");
  const sniffed = sniffType(bytes);
  if (sniffed !== declaredType) throw new EvidenceValidationError(`File content does not match ${declaredType}.`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) throw new EvidenceValidationError("Integrity check failed: hash mismatch.");
  return { sha256, contentType: sniffed };
}

export function evidenceKey(org: string, order: string, kind: string, sha256: string, type: EvidenceType): string {
  if (!/^[0-9a-f-]{36}$/.test(org) || !/^[0-9a-f-]{36}$/.test(order) || !/^[a-z_]{3,40}$/.test(kind)) throw new EvidenceValidationError("Invalid evidence key parts.");
  return `evidence/${org}/${order}/${kind}-${sha256.slice(0, 16)}.${EVIDENCE_TYPES[type]}`;
}

const KEY_RE = /^evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+$/;
const assertKey = (k: string) => { if (!KEY_RE.test(k)) throw new EvidenceValidationError("Invalid evidence key."); };

export class LocalFsStore implements EvidenceStore {
  readonly backend = "local" as const;
  constructor(private root: string) {}
  private abs(key: string) { assertKey(key); return path.join(/*turbopackIgnore: true*/ this.root, key); }
  async put(key: string, bytes: Buffer, contentType?: EvidenceType) {
    void contentType; // the filesystem stores bytes only; type is recorded in evidence_objects
    const abs = this.abs(key);
    await mkdir(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.${randomUUID()}.part`;
    await writeFile(tmp, bytes);
    try { await stat(abs); await rm(tmp); } catch { await rename(tmp, abs); }  // content-addressed: existing key = same bytes
  }
  async get(key: string) { try { return await readFile(this.abs(key)); } catch { return null; } }
  async delete(key: string) { await rm(this.abs(key), { force: true }); }
  async list(prefix: string) {
    const base = path.join(/*turbopackIgnore: true*/ this.root, prefix);
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: import("node:fs").Dirent[];
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (!e.name.endsWith(".part")) out.push(path.relative(this.root, p).split(path.sep).join("/"));
      }
    };
    await walk(base);
    return out.sort();
  }
}

type Fetch = typeof fetch;
/** Private Supabase Storage bucket via the Storage REST API. The service key never leaves the server. */
export class SupabaseStorageStore implements EvidenceStore {
  readonly backend = "supabase" as const;
  constructor(private url: string, private serviceKey: string, private bucket = "evidence", private fetchImpl: Fetch = fetch) {
    if (!url || !serviceKey) throw new Error("Supabase Storage requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (server-only).");
  }
  private obj(key: string) { assertKey(key); return `${this.url.replace(/\/+$/, "")}/storage/v1/object/${this.bucket}/${key}`; }
  private headers(extra: Record<string, string> = {}) { return { authorization: `Bearer ${this.serviceKey}`, apikey: this.serviceKey, ...extra }; }
  async put(key: string, bytes: Buffer, contentType: EvidenceType) {
    const res = await this.fetchImpl(this.obj(key), { method: "POST", headers: this.headers({ "content-type": contentType, "x-upsert": "false" }), body: new Uint8Array(bytes) });
    if (res.ok) return;
    const body = await res.text();
    if (res.status === 409 || /Duplicate|already exists/i.test(body)) return; // content-addressed key: idempotent
    throw new Error(`storage put failed (${res.status})`);
  }
  async get(key: string) {
    const res = await this.fetchImpl(this.obj(key).replace("/object/", "/object/authenticated/"), { headers: this.headers() });
    if (res.status === 404 || res.status === 400) return null;
    if (!res.ok) throw new Error(`storage get failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
  async delete(key: string) {
    assertKey(key);
    const res = await this.fetchImpl(`${this.url.replace(/\/+$/, "")}/storage/v1/object/${this.bucket}`, { method: "DELETE",
      headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ prefixes: [key] }) });
    if (!res.ok) throw new Error(`storage delete failed (${res.status})`);
  }
  async list(prefix: string) {
    const out: string[] = [];
    const walk = async (p: string): Promise<void> => {
      const res = await this.fetchImpl(`${this.url.replace(/\/+$/, "")}/storage/v1/object/list/${this.bucket}`, { method: "POST",
        headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify({ prefix: p, limit: 1000, offset: 0 }) });
      if (!res.ok) throw new Error(`storage list failed (${res.status})`);
      for (const e of (await res.json()) as { name: string; id: string | null }[]) {
        const full = `${p.replace(/\/+$/, "")}/${e.name}`;
        if (e.id === null) await walk(full); else out.push(full);
      }
    };
    await walk(prefix);
    return out.sort();
  }
}

export function storeFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl?: Fetch): EvidenceStore {
  const backend = env.EVIDENCE_BACKEND ?? "local";
  if (backend === "local") return new LocalFsStore(env.EVIDENCE_DIR ?? ".data");
  if (backend === "supabase") return new SupabaseStorageStore(env.SUPABASE_URL ?? "", env.SUPABASE_SERVICE_ROLE_KEY ?? "", env.EVIDENCE_BUCKET ?? "evidence", fetchImpl);
  if (backend === "s3") throw new Error("EVIDENCE_BACKEND=s3 is not implemented (optional adapter; no account authorized).");
  throw new Error(`Unknown EVIDENCE_BACKEND ${backend}`);
}

/** Expiring links: HMAC(path|exp) with a server secret. A link is necessary but not sufficient: the route re-authorizes. */
export function signEvidenceLink(key: string, secret: string, ttlSeconds = 300, now = Date.now()): string {
  assertKey(key);
  const exp = Math.floor(now / 1000) + ttlSeconds;
  const sig = createHmac("sha256", secret).update(`${key}|${exp}`).digest("base64url");
  return `/api/evidence?k=${encodeURIComponent(key)}&e=${exp}&s=${sig}`;
}
export function verifyEvidenceLink(key: string, exp: string, sig: string, secret: string, now = Date.now()): "ok" | "expired" | "invalid" {
  if (!KEY_RE.test(key) || !/^\d{1,12}$/.test(exp)) return "invalid";
  const want = createHmac("sha256", secret).update(`${key}|${exp}`).digest();
  let got: Buffer;
  try { got = Buffer.from(sig, "base64url"); } catch { return "invalid"; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return "invalid";
  return Number(exp) * 1000 < now ? "expired" : "ok";
}

/**
 * Resumable upload for poor connectivity: chunks are appended at an explicit offset (a retried chunk at an
 * already-written offset is ignored), and completion verifies size + SHA-256 before the object is stored.
 */
export class ResumableUploads {
  constructor(private dir: string, private store: EvidenceStore) {}
  private meta(id: string) { if (!/^[0-9a-f-]{36}$/.test(id)) throw new EvidenceValidationError("bad upload id"); return path.join(/*turbopackIgnore: true*/ this.dir, `${id}.json`); }
  private data(id: string) { return path.join(/*turbopackIgnore: true*/ this.dir, `${id}.bin`); }
  async start(key: string, size: number, sha256: string, contentType: EvidenceType): Promise<string> {
    assertKey(key);
    if (size <= 0 || size > MAX_EVIDENCE_BYTES) throw new EvidenceValidationError("Photo must be under 10 MB.");
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new EvidenceValidationError("sha256 required");
    const id = randomUUID();
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.meta(id), JSON.stringify({ key, size, sha256, contentType }));
    await writeFile(this.data(id), Buffer.alloc(0));
    return id;
  }
  async offset(id: string): Promise<number> { return (await stat(this.data(id))).size; }
  async append(id: string, offset: number, chunk: Buffer): Promise<number> {
    const m = JSON.parse(await readFile(this.meta(id), "utf8")) as { size: number };
    const have = await this.offset(id);
    if (offset < have) return have;                                   // duplicate retry of a written chunk
    if (offset > have) throw new EvidenceValidationError(`offset gap: expected ${have}`);
    if (have + chunk.length > m.size) throw new EvidenceValidationError("chunk exceeds declared size");
    await appendFile(this.data(id), chunk);
    return have + chunk.length;
  }
  async complete(id: string): Promise<StoredObject> {
    const m = JSON.parse(await readFile(this.meta(id), "utf8")) as { key: string; size: number; sha256: string; contentType: EvidenceType };
    const bytes = await readFile(this.data(id));
    if (bytes.length !== m.size) throw new EvidenceValidationError(`incomplete upload: ${bytes.length}/${m.size} bytes`);
    const v = validateEvidence(bytes, m.contentType, m.sha256);
    await this.store.put(m.key, bytes, v.contentType);
    await rm(this.meta(id), { force: true }); await rm(this.data(id), { force: true });
    return { key: m.key, sha256: v.sha256, size: bytes.length, contentType: v.contentType };
  }
}
