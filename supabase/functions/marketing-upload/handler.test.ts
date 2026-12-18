// Run: node --experimental-strip-types --test supabase/functions/marketing-upload/handler.test.ts
// (also runs under `deno test`). Uses stand-ins for Supabase Auth, Make.com and Storage; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHandler, type Config } from "./handler.ts";
import { OBJECT_PATH_RE, buildObjectPath, slug } from "./validate.ts";

const fx = (n: string): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(new URL(`./test-fixtures/${n}`, import.meta.url)));
const SB = "https://project.supabase.test";
const MAKE = "https://hook.make.test/abc";
const ADMIN_JWT = "aaa.admin.sig", CUSTOMER_JWT = "aaa.customer.sig", TOKEN = "t0ken-for-tests-0123456789";

type World = { stored: Map<string, { bytes: Uint8Array; type: string }>; makeDown?: boolean; makeBare?: boolean; makeRejects?: boolean; makeKey?: string; storageDown?: boolean; makeCalls: FormData[] };

function setup(over: Partial<Config> = {}) {
  const world: World = { stored: new Map(), makeCalls: [] };
  const fakeFetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const auth = new Headers(init.headers).get("authorization") ?? "";
    if (url === `${SB}/auth/v1/user`) {
      if (auth === `Bearer ${ADMIN_JWT}`) return Response.json({ id: "admin-1" });
      if (auth === `Bearer ${CUSTOMER_JWT}`) return Response.json({ id: "cust-1" });
      return new Response("{}", { status: 401 });
    }
    if (url === `${SB}/rest/v1/rpc/is_admin`) return Response.json(auth === `Bearer ${ADMIN_JWT}`);
    if (url === MAKE) {
      if (world.makeDown) throw new TypeError("fetch failed");
      const fd = await new Response(init.body as BodyInit).formData();
      world.makeCalls.push(fd);
      if (world.makeBare) return new Response("Accepted");
      if (world.makeRejects) return Response.json({ upload_status: "rejected", error: "invalid_payload" }, { status: 422 });
      const path = String(fd.get("object_path"));
      if (world.storageDown) return Response.json({ upload_status: "failed", error: "storage_upload_failed" }, { status: 502 });
      if (world.stored.has(path)) return Response.json({ upload_status: "conflict" }, { status: 409 });
      const img = fd.get("image") as File;
      world.stored.set(path, { bytes: new Uint8Array(await img.arrayBuffer()), type: String(fd.get("mime_type")) });
      return Response.json({ upload_status: "uploaded", object_path: path, storage_key: world.makeKey ?? `marketing-assets/${path}` });
    }
    const pub = `${SB}/storage/v1/object/public/marketing-assets/`;
    if (url.startsWith(pub)) {
      const o = world.stored.get(url.slice(pub.length));
      if (!o || world.storageDown) return new Response(null, { status: 400 });
      return new Response(null, { status: 200, headers: { "content-type": o.type, "content-length": String(o.bytes.byteLength) } });
    }
    throw new Error("unexpected fetch " + url);
  };
  let n = 0;
  const cfg: Config = {
    supabaseUrl: SB, supabaseAnonKey: "anon", makeWebhookUrl: MAKE, uploadToken: TOKEN,
    allowedOrigins: ["https://tavelya.vercel.app"], rateLimit: 30, rateWindowMs: 600_000,
    makeTimeoutMs: 2000, verifyAttempts: 2, verifyDelayMs: 1, ...over,
  };
  const logs: string[] = [];
  const handle = createHandler(cfg, {
    fetch: fakeFetch as typeof fetch,
    now: () => new Date("2026-12-18T12:00:00Z"),
    uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    sleep: async () => {},
    log: (e) => logs.push(JSON.stringify(e)),
  });
  return { world, handle, logs };
}

function upload(file: Uint8Array<ArrayBuffer> | null, opts: { name?: string; type?: string; auth?: string; token?: string; fields?: Record<string, string> } = {}) {
  const fd = new FormData();
  if (file) fd.append("image", new Blob([file], { type: opts.type ?? "" }), opts.name ?? "x.bin");
  for (const [k, v] of Object.entries(opts.fields ?? {})) fd.append(k, v);
  const headers: Record<string, string> = { origin: "https://tavelya.vercel.app" };
  if (opts.auth) headers.authorization = `Bearer ${opts.auth}`;
  if (opts.token) headers["x-upload-token"] = opts.token;
  return new Request("https://fn.test/marketing-upload", { method: "POST", body: fd, headers });
}

for (const [file, mime] of [["test.jpg", "image/jpeg"], ["test.png", "image/png"], ["test.webp", "image/webp"]] as const) {
  test(`valid ${mime} upload returns a verified public URL`, async () => {
    const { handle, world } = setup();
    const res = await handle(upload(fx(file), { name: file, type: mime, auth: ADMIN_JWT, fields: { campaign: "Winter Sale 2026", platform: "instagram", caption: "Hi\nthere", content_type: "promo" } }));
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.equal(body.upload_status, "uploaded");
    assert.equal(body.mime_type, mime);
    assert.equal(body.file_size, fx(file).byteLength);
    assert.equal(body.original_filename, file);
    assert.match(body.object_path, OBJECT_PATH_RE);
    assert.match(body.object_path, /^campaigns\/2026\/12\/winter-sale-2026-20261218120000-/);
    assert.equal(body.public_url, `${SB}/storage/v1/object/public/marketing-assets/${body.object_path}`);
    assert.equal(body.created_at, "2026-12-18T12:00:00.000Z");
    assert.ok(world.stored.has(body.object_path));
    const sent = world.makeCalls[0];
    assert.equal(String(sent.get("caption")).replace(/\r\n/g, "\n"), "Hi\nthere"); // multipart sends CRLF
    assert.equal(sent.get("bucket"), "marketing-assets");
    assert.equal(res.headers.get("access-control-allow-origin"), "https://tavelya.vercel.app");
  });
}

test("upload token (for Make / the marketing agent) is accepted, by header or bearer", async () => {
  const { handle } = setup();
  assert.equal((await handle(upload(fx("test.png"), { token: TOKEN }))).status, 201);
  assert.equal((await handle(upload(fx("test.png"), { auth: TOKEN }))).status, 201);
});

test("unsupported files are rejected by content, not by name", async () => {
  const { handle, world } = setup();
  const gif = await handle(upload(fx("test.gif"), { name: "x.png", type: "image/png", auth: ADMIN_JWT }));
  assert.equal(gif.status, 415);
  assert.equal((await gif.json()).error.code, "unsupported_file_type");
  const svg = await handle(upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), { name: "a.jpg", type: "image/jpeg", auth: ADMIN_JWT }));
  assert.equal(svg.status, 415);
  const lie = await handle(upload(fx("test.png"), { name: "a.jpg", type: "image/jpeg", auth: ADMIN_JWT }));
  assert.equal((await lie.json()).error.code, "mime_mismatch");
  assert.equal(world.makeCalls.length, 0);
});

test("files over 10 MB are rejected before anything is sent", async () => {
  const { handle, world } = setup();
  const big = new Uint8Array(10 * 1024 * 1024 + 1); big.set(fx("test.jpg"));
  const res = await handle(upload(big, { type: "image/jpeg", auth: ADMIN_JWT }));
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error.code, "file_too_large");
  const exact = new Uint8Array(10 * 1024 * 1024); exact.set(fx("test.jpg"));
  assert.equal((await handle(upload(exact, { type: "image/jpeg", auth: ADMIN_JWT }))).status, 201);
  assert.equal(world.makeCalls.length, 1);
});

test("missing or wrong authentication is rejected", async () => {
  const { handle, world } = setup();
  assert.equal((await handle(upload(fx("test.jpg")))).status, 401);
  assert.equal((await handle(upload(fx("test.jpg"), { token: "wrong" }))).status, 401);
  assert.equal((await handle(upload(fx("test.jpg"), { auth: "a.bad.jwt" }))).status, 401);
  assert.equal((await handle(upload(fx("test.jpg"), { auth: CUSTOMER_JWT }))).status, 403);
  assert.equal(world.makeCalls.length, 0);
});

test("duplicate filenames get distinct objects; nothing is overwritten", async () => {
  const { handle, world } = setup();
  const a = await (await handle(upload(fx("test.jpg"), { name: "same.jpg", auth: ADMIN_JWT }))).json();
  const b = await (await handle(upload(fx("test.jpg"), { name: "same.jpg", auth: ADMIN_JWT }))).json();
  assert.notEqual(a.object_path, b.object_path);
  assert.equal(world.stored.size, 2);
});

test("path traversal in filename or campaign cannot reach the object path", async () => {
  const { handle } = setup();
  const r = await (await handle(upload(fx("test.jpg"), { name: "../../books/evil.jpg", auth: ADMIN_JWT, fields: { campaign: "../../books", filename: "..\\..\\x.php" } }))).json();
  assert.match(r.object_path, OBJECT_PATH_RE);
  assert.ok(!r.object_path.includes(".."));
  assert.equal(r.original_filename, "x.php");
  assert.equal(slug("../../etc/passwd"), "etc-passwd");
});

test("Make.com unreachable -> 502 make_unavailable", async () => {
  const { handle, world } = setup(); world.makeDown = true;
  const res = await handle(upload(fx("test.jpg"), { auth: ADMIN_JWT }));
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error.code, "make_unavailable");
});

test("Make.com scenario without a Webhook response -> 502 make_not_configured", async () => {
  const { handle, world } = setup(); world.makeBare = true;
  const res = await handle(upload(fx("test.jpg"), { auth: ADMIN_JWT }));
  assert.equal((await res.json()).error.code, "make_not_configured");
});

test("Make.com rejecting the payload -> 502 make_rejected", async () => {
  const { handle, world } = setup(); world.makeRejects = true;
  assert.equal((await (await handle(upload(fx("test.jpg"), { auth: ADMIN_JWT }))).json()).error.code, "make_rejected");
});

test("Make.com reporting a different storage key -> 502 storage_path_mismatch", async () => {
  const { handle, world } = setup(); world.makeKey = "marketing-assets/elsewhere.jpg";
  assert.equal((await (await handle(upload(fx("test.jpg"), { auth: ADMIN_JWT }))).json()).error.code, "storage_path_mismatch");
});

test("Supabase Storage failing -> 502, no public URL returned", async () => {
  const { handle, world } = setup(); world.storageDown = true;
  const body = await (await handle(upload(fx("test.jpg"), { auth: ADMIN_JWT }))).json();
  assert.equal(body.upload_status, "failed");
  assert.equal(body.public_url, undefined);
});

test("errors and logs never contain secrets", async () => {
  const { handle, logs } = setup();
  const bodies = [
    await (await handle(upload(fx("test.jpg"), { token: "wrong" }))).text(),
    await (await handle(upload(fx("test.jpg"), { token: TOKEN }))).text(),
  ];
  for (const s of [...bodies, ...logs]) { assert.ok(!s.includes(TOKEN)); assert.ok(!s.includes(MAKE)); }
});

test("rate limit applies per caller", async () => {
  const { handle } = setup({ rateLimit: 2 });
  for (let i = 0; i < 2; i++) assert.equal((await handle(upload(fx("test.png"), { token: TOKEN }))).status, 201);
  const res = await handle(upload(fx("test.png"), { token: TOKEN }));
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
});

test("other methods, non-multipart bodies, bad platform and CORS", async () => {
  const { handle } = setup();
  assert.equal((await handle(new Request("https://fn.test/", { method: "GET" }))).status, 405);
  const pre = await handle(new Request("https://fn.test/", { method: "OPTIONS", headers: { origin: "https://evil.example" } }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), null);
  const js = await handle(new Request("https://fn.test/", { method: "POST", body: "{}", headers: { "content-type": "application/json", "x-upload-token": TOKEN } }));
  assert.equal(js.status, 415);
  const pf = await handle(upload(fx("test.jpg"), { token: TOKEN, fields: { platform: "tiktok" } }));
  assert.equal((await pf.json()).error.code, "invalid_platform");
  assert.equal((await handle(upload(null, { token: TOKEN, fields: { campaign: "x" } }))).status, 400);
});

test("object path shape", () => {
  const p = buildObjectPath({ mime: "image/webp", ext: "webp" }, "", new Date("2026-01-02T03:04:05Z"), "ABCDEF01-2345-4678-9abc-def012345678");
  assert.equal(p, "campaigns/2026/01/creative-20260102030405-abcdef01-2345-4678-9abc-def012345678.webp");
  assert.match(p, OBJECT_PATH_RE);
});
