import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { evidenceKey, LocalFsStore, ResumableUploads, signEvidenceLink, sniffType, storeFromEnv, SupabaseStorageStore, validateEvidence, verifyEvidenceLink } from "@/server/adapters/storage";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const ORG = "10000000-0000-0000-0000-00000000000a", ORDER = "30000000-0000-0000-0000-000000000001";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("B26 evidence validation", () => {
  it("sniffs magic bytes and refuses mismatched or disguised content", () => {
    expect(sniffType(PNG)).toBe("image/png");
    expect(sniffType(JPEG)).toBe("image/jpeg");
    expect(() => validateEvidence(PNG, "image/jpeg")).toThrow(/does not match/);
    expect(() => validateEvidence(Buffer.from("MZ\x90\x00 executable"), "image/png")).toThrow(/does not match/);
    expect(() => validateEvidence(PNG, "image/gif")).toThrow(/JPEG, PNG/);
    expect(() => validateEvidence(Buffer.concat([JPEG, Buffer.alloc(11 * 1024 * 1024)]), "image/jpeg")).toThrow(/10 MB/);
  });
  it("verifies a client-supplied hash", () => {
    expect(validateEvidence(PNG, "image/png", sha(PNG)).sha256).toBe(sha(PNG));
    expect(() => validateEvidence(PNG, "image/png", "0".repeat(64))).toThrow(/hash mismatch/);
  });
  it("builds order-scoped content-addressed keys that satisfy the DB path rule", () => {
    const k = evidenceKey(ORG, ORDER, "delivery_photo", sha(PNG), "image/png");
    expect(k).toMatch(/^evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+$/);
    expect(() => evidenceKey("../../etc", ORDER, "x_kind", sha(PNG), "image/png")).toThrow();
  });
});

describe("B26 local store, signed links, resumable upload", () => {
  it("stores idempotently, lists, deletes, and rejects traversal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rg-ev-"));
    try {
      const s = new LocalFsStore(dir); const k = evidenceKey(ORG, ORDER, "delivery_photo", sha(PNG), "image/png");
      await s.put(k, PNG, "image/png"); await s.put(k, PNG, "image/png");
      expect((await s.get(k))?.equals(PNG)).toBe(true);
      expect(await s.list("evidence")).toEqual([k]);
      await expect(s.put("evidence/../../x", PNG, "image/png")).rejects.toThrow(/Invalid evidence key/);
      await s.delete(k);
      expect(await s.get(k)).toBeNull();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("signed links expire and cannot be tampered with", () => {
    const k = evidenceKey(ORG, ORDER, "delivery_photo", sha(PNG), "image/png"), secret = "s".repeat(32), now = Date.UTC(2026, 11, 15, 12);
    const u = new URL(signEvidenceLink(k, secret, 300, now), "http://x");
    const [kk, e, sg] = [u.searchParams.get("k")!, u.searchParams.get("e")!, u.searchParams.get("s")!];
    expect(verifyEvidenceLink(kk, e, sg, secret, now + 1000)).toBe("ok");
    expect(verifyEvidenceLink(kk, e, sg, secret, now + 301_000)).toBe("expired");
    expect(verifyEvidenceLink(kk, String(Number(e) + 3600), sg, secret, now)).toBe("invalid");
    expect(verifyEvidenceLink(kk.replace("delivery", "pickup"), e, sg, secret, now)).toBe("invalid");
    expect(verifyEvidenceLink(kk, e, sg, "t".repeat(32), now)).toBe("invalid");
  });
  it("resumes after a dropped connection, ignores duplicate chunks, verifies the hash", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rg-up-"));
    try {
      const store = new LocalFsStore(path.join(dir, "store")); const up = new ResumableUploads(path.join(dir, "uploads"), store);
      const k = evidenceKey(ORG, ORDER, "delivery_photo", sha(JPEG), "image/jpeg");
      const id = await up.start(k, JPEG.length, sha(JPEG), "image/jpeg");
      expect(await up.append(id, 0, JPEG.subarray(0, 100))).toBe(100);
      expect(await up.append(id, 0, JPEG.subarray(0, 100))).toBe(100);          // retried chunk after timeout
      await expect(up.append(id, 150, JPEG.subarray(150))).rejects.toThrow(/offset gap/);
      expect(await up.offset(id)).toBe(100);                                     // client asks where to resume
      await expect(up.complete(id)).rejects.toThrow(/incomplete upload/);
      await up.append(id, 100, JPEG.subarray(100));
      expect((await up.complete(id)).sha256).toBe(sha(JPEG));
      expect((await store.get(k))?.equals(JPEG)).toBe(true);
      const bad = await up.start(evidenceKey(ORG, ORDER, "pickup_photo", sha(JPEG), "image/jpeg"), JPEG.length, "0".repeat(64), "image/jpeg");
      await up.append(bad, 0, JPEG);
      await expect(up.complete(bad)).rejects.toThrow(/hash mismatch/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("B26 Supabase Storage adapter (contract, mocked REST)", () => {
  it("fails clearly without server credentials and never falls back", () => {
    expect(() => storeFromEnv({ EVIDENCE_BACKEND: "supabase" })).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() => storeFromEnv({ EVIDENCE_BACKEND: "s3" })).toThrow(/not implemented/);
    expect(storeFromEnv({}).backend).toBe("local");
  });
  it("uses private object endpoints with the service key, treats duplicates as idempotent", async () => {
    const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string> });
      if (init.method === "POST" && url.includes("/object/evidence/")) return new Response('{"error":"Duplicate"}', { status: 409 });
      if (url.includes("/object/authenticated/")) return new Response(PNG, { status: 200 });
      if (url.includes("/object/list/")) {
        const body = JSON.parse(String(init.body)) as { prefix: string };
        return new Response(JSON.stringify(body.prefix === "evidence" ? [{ name: ORG, id: null }] : body.prefix.endsWith(ORG) ? [{ name: ORDER, id: null }] : [{ name: "a.png", id: "x" }]), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const s = new SupabaseStorageStore("https://proj.supabase.test", "service-key-test", "evidence", f);
    const k = evidenceKey(ORG, ORDER, "delivery_photo", sha(PNG), "image/png");
    await s.put(k, PNG, "image/png");
    expect((await s.get(k))?.equals(PNG)).toBe(true);
    expect(await s.list("evidence")).toEqual([`evidence/${ORG}/${ORDER}/a.png`]);
    await s.delete(k);
    expect(calls[0]!.headers.authorization).toBe("Bearer service-key-test");
    expect(calls[0]!.headers["x-upsert"]).toBe("false");
    expect(calls.every((c) => c.url.startsWith("https://proj.supabase.test/storage/v1/object/"))).toBe(true);
  });
});
