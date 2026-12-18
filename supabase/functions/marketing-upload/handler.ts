// POST marketing image -> validate -> Make.com webhook (uploads to Supabase Storage) -> verify public URL.
// All secrets come from the server environment. Nothing secret is ever logged or returned.

import {
  BUCKET, MAX_FILE_BYTES, MAX_REQUEST_BYTES, OBJECT_PATH_RE, PLATFORMS,
  buildObjectPath, cleanOriginalName, cleanText, declaredTypeMatches, safeEqual, slug, sniffImage,
} from "./validate.ts";

export type Config = {
  supabaseUrl: string;        // SUPABASE_URL (provided by Supabase to every Edge Function)
  supabaseAnonKey: string;    // SUPABASE_ANON_KEY (public key, used to ask Supabase who a token belongs to)
  makeWebhookUrl: string;     // MAKE_WEBHOOK_URL (secret)
  makeApiKey?: string;        // MAKE_WEBHOOK_API_KEY (optional; sent as x-make-apikey)
  uploadToken?: string;       // MARKETING_UPLOAD_TOKEN (optional; for Make.com / the marketing agent)
  allowedOrigins: string[];   // ALLOWED_ORIGINS
  rateLimit: number;          // uploads per caller per window
  rateWindowMs: number;
  makeTimeoutMs: number;
  verifyAttempts: number;
  verifyDelayMs: number;
};

export type Deps = {
  fetch: typeof fetch;
  now: () => Date;
  uuid: () => string;
  sleep: (ms: number) => Promise<void>;
  log: (event: Record<string, unknown>) => void;
};

class HttpError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function configFromEnv(get: (k: string) => string | undefined): Config {
  const num = (k: string, d: number) => { const v = Number(get(k)); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    supabaseUrl: (get("SUPABASE_URL") ?? "").replace(/\/+$/, ""),
    // Supabase provides SUPABASE_ANON_KEY. If legacy keys are turned off, set MARKETING_SUPABASE_PUBLIC_KEY to the publishable key.
    supabaseAnonKey: get("MARKETING_SUPABASE_PUBLIC_KEY") || get("SUPABASE_ANON_KEY") || "",
    makeWebhookUrl: get("MAKE_WEBHOOK_URL") ?? "",
    makeApiKey: get("MAKE_WEBHOOK_API_KEY") || undefined,
    uploadToken: get("MARKETING_UPLOAD_TOKEN") || undefined,
    allowedOrigins: (get("ALLOWED_ORIGINS") ?? "https://tavelya.vercel.app").split(",").map((s) => s.trim()).filter(Boolean),
    rateLimit: num("MARKETING_UPLOAD_RATE_LIMIT", 30),
    rateWindowMs: num("MARKETING_UPLOAD_RATE_WINDOW_SECONDS", 600) * 1000,
    makeTimeoutMs: num("MAKE_TIMEOUT_SECONDS", 60) * 1000,
    verifyAttempts: 4,
    verifyDelayMs: 750,
  };
}

/** Fixed-window counter per key. Per function instance: a best-effort brake, not a hard quota. */
function limiter(max: number, windowMs: number, now: () => Date) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (key: string): number => {
    const t = now().getTime();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.reset <= t) { hits.set(key, { n: 1, reset: t + windowMs }); return 0; }
    h.n++;
    return h.n > max ? Math.ceil((h.reset - t) / 1000) : 0;
  };
}

async function readLimited(req: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const len = Number(req.headers.get("content-length"));
  if (Number.isFinite(len) && len > max) throw tooLarge();
  if (!req.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw tooLarge(); }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}
const tooLarge = () => new HttpError(413, "file_too_large", "The image is larger than 10 MB.");

export function createHandler(cfg: Config, deps: Deps) {
  const callerLimit = limiter(cfg.rateLimit, cfg.rateWindowMs, deps.now);
  const authFailLimit = limiter(20, cfg.rateWindowMs, deps.now);

  function cors(req: Request): Record<string, string> {
    const origin = req.headers.get("origin") ?? "";
    const h: Record<string, string> = {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-upload-token",
      "Access-Control-Max-Age": "600",
      Vary: "Origin",
    };
    if (origin && cfg.allowedOrigins.includes(origin)) h["Access-Control-Allow-Origin"] = origin;
    return h;
  }

  const json = (req: Request, status: number, body: unknown, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...cors(req), ...extra },
    });

  /** Returns a caller id (never a secret). Throws 401/403. */
  async function authenticate(req: Request): Promise<{ id: string; kind: "token" | "admin" }> {
    const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    const headerToken = (req.headers.get("x-upload-token") ?? "").trim();
    if (cfg.uploadToken) {
      if (headerToken && safeEqual(headerToken, cfg.uploadToken)) return { id: "upload-token", kind: "token" };
      if (bearer && safeEqual(bearer, cfg.uploadToken)) return { id: "upload-token", kind: "token" };
    }
    if (headerToken) throw new HttpError(401, "unauthorized", "The upload token is not valid.");
    if (!bearer || bearer.split(".").length !== 3) throw new HttpError(401, "unauthorized", "Sign in as an admin or send a valid upload token.");
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) throw new HttpError(500, "server_not_configured", "The upload service is not configured.");

    const headers = { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${bearer}` };
    let userRes: Response;
    try { userRes = await deps.fetch(`${cfg.supabaseUrl}/auth/v1/user`, { headers }); }
    catch { throw new HttpError(503, "auth_unavailable", "Could not reach the sign-in service. Try again."); }
    if (!userRes.ok) throw new HttpError(401, "unauthorized", "Your session has expired. Sign in again.");
    const user = await userRes.json().catch(() => null) as { id?: string } | null;
    if (!user?.id) throw new HttpError(401, "unauthorized", "Your session has expired. Sign in again.");

    // Same rule the database uses everywhere else: public.is_admin() (approved admin profile).
    let adminRes: Response;
    try {
      adminRes = await deps.fetch(`${cfg.supabaseUrl}/rest/v1/rpc/is_admin`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}",
      });
    } catch { throw new HttpError(503, "auth_unavailable", "Could not check admin access. Try again."); }
    const isAdmin = adminRes.ok && (await adminRes.json().catch(() => false)) === true;
    if (!isAdmin) throw new HttpError(403, "forbidden", "Only Tavelya admins can upload marketing images.");
    return { id: `user:${user.id}`, kind: "admin" };
  }

  async function parseUpload(req: Request) {
    const ct = req.headers.get("content-type") ?? "";
    if (!/^multipart\/form-data/i.test(ct)) throw new HttpError(415, "unsupported_media_type", "Send the image as multipart/form-data in a field named \"image\".");
    const raw = await readLimited(req, MAX_REQUEST_BYTES);
    let form: FormData;
    try { form = await new Response(raw, { headers: { "content-type": ct } }).formData(); }
    catch { throw new HttpError(400, "bad_request", "The upload could not be read. Send multipart/form-data."); }

    const file = form.get("image");
    if (!file || typeof file === "string") throw new HttpError(400, "missing_image", "Attach the image in a field named \"image\".");
    if (form.getAll("image").length > 1) throw new HttpError(400, "too_many_files", "Send one image per request.");
    if (file.size === 0) throw new HttpError(400, "empty_file", "The image is empty.");
    if (file.size > MAX_FILE_BYTES) throw tooLarge();

    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = sniffImage(bytes);
    if (!kind) throw new HttpError(415, "unsupported_file_type", "Only JPEG, PNG and WebP images are accepted.");
    if (!declaredTypeMatches(file.type, kind)) {
      throw new HttpError(415, "mime_mismatch", `The file is really ${kind.mime}, but it was sent as ${cleanText(file.type, 60)}.`);
    }

    const platformRaw = cleanText(form.get("platform"), 40).toLowerCase();
    if (platformRaw && !(PLATFORMS as readonly string[]).includes(platformRaw)) {
      throw new HttpError(400, "invalid_platform", `platform must be one of: ${PLATFORMS.join(", ")}.`);
    }
    return {
      bytes, kind,
      originalFilename: cleanOriginalName(form.get("filename") || file.name) || `upload.${kind.ext}`,
      campaign: slug(form.get("campaign"), 60),
      platform: platformRaw,
      caption: cleanText(form.get("caption"), 2200, true),
      contentType: slug(form.get("content_type"), 40),
    };
  }

  async function sendToMake(up: Awaited<ReturnType<typeof parseUpload>>, objectPath: string, requestId: string, createdAt: string) {
    if (!cfg.makeWebhookUrl) throw new HttpError(500, "server_not_configured", "The upload service is not configured.");
    const fd = new FormData();
    fd.append("image", new Blob([up.bytes], { type: up.kind.mime }), objectPath.split("/").pop()!);
    const fields: Record<string, string> = {
      request_id: requestId, bucket: BUCKET, object_path: objectPath, mime_type: up.kind.mime,
      file_size: String(up.bytes.byteLength), original_filename: up.originalFilename, campaign: up.campaign,
      platform: up.platform, caption: up.caption, content_type: up.contentType, created_at: createdAt,
    };
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);

    const headers: Record<string, string> = { Accept: "application/json" };
    if (cfg.makeApiKey) headers["x-make-apikey"] = cfg.makeApiKey;
    let res: Response;
    try {
      res = await deps.fetch(cfg.makeWebhookUrl, { method: "POST", body: fd, headers, signal: AbortSignal.timeout(cfg.makeTimeoutMs) });
    } catch (e) {
      const timeout = (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError";
      throw new HttpError(502, "make_unavailable", timeout ? "The automation service (Make.com) did not answer in time." : "Could not reach the automation service (Make.com).");
    }
    const text = await res.text().catch(() => "");
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(text); } catch { /* not JSON */ }

    if (res.status === 409 || body?.upload_status === "conflict") {
      throw new HttpError(409, "object_exists", "A file already exists at that path. Nothing was overwritten.");
    }
    if (body?.upload_status === "rejected") {
      throw new HttpError(502, "make_rejected", "Make.com refused the image details. Check the scenario's validation step.");
    }
    if (!res.ok || !body) {
      // A bare "Accepted" means the scenario has no Webhook response module, or its validation filter rejected the payload.
      const code = res.ok ? "make_not_configured" : "make_error";
      throw new HttpError(502, code, res.ok
        ? "Make.com accepted the image but did not confirm a Supabase upload. Check the scenario's upload and Webhook response modules."
        : `Make.com reported an error (HTTP ${res.status}).`);
    }
    if (body.upload_status !== "uploaded") {
      throw new HttpError(502, "storage_upload_failed", "Make.com could not upload the image to Supabase Storage.");
    }
    // Prefer the key Supabase reported (with or without the bucket prefix); fall back to the echoed path.
    const returned = String(body.storage_key || body.object_path || "").replace(new RegExp(`^${BUCKET}/`), "");
    if (returned !== objectPath) throw new HttpError(502, "storage_path_mismatch", "Make.com stored the image under an unexpected path.");
  }

  async function verifyPublicUrl(url: string, size: number, mime: string): Promise<boolean> {
    for (let i = 0; i < cfg.verifyAttempts; i++) {
      if (i) await deps.sleep(cfg.verifyDelayMs * i);
      try {
        const r = await deps.fetch(url, { method: "HEAD", cache: "no-store" } as RequestInit);
        const type = (r.headers.get("content-type") ?? "").split(";")[0].trim();
        const len = r.headers.get("content-length");
        if (r.ok && type === mime && (len === null || Number(len) === size)) return true;
      } catch { /* retry */ }
    }
    return false;
  }

  return async function handle(req: Request): Promise<Response> {
    const requestId = deps.uuid();
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "POST") return json(req, 405, fail(requestId, "method_not_allowed", "Use POST."), { Allow: "POST, OPTIONS" });

    const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
    try {
      let caller;
      try { caller = await authenticate(req); }
      catch (e) {
        if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
          const wait = authFailLimit(`ip:${ip}`);
          if (wait) throw new HttpError(429, "rate_limited", "Too many failed attempts. Try again later.", { retry_after: wait });
        }
        throw e;
      }
      const wait = callerLimit(caller.id);
      if (wait) throw new HttpError(429, "rate_limited", `Upload limit reached. Try again in ${wait} seconds.`, { retry_after: wait });

      const up = await parseUpload(req);
      const now = deps.now();
      const createdAt = now.toISOString();
      const objectPath = buildObjectPath(up.kind, up.campaign, now, deps.uuid());
      if (!OBJECT_PATH_RE.test(objectPath)) throw new HttpError(500, "internal_error", "Could not create a safe file name.");

      await sendToMake(up, objectPath, requestId, createdAt);

      const publicUrl = `${cfg.supabaseUrl}/storage/v1/object/public/${BUCKET}/${objectPath}`;
      if (!(await verifyPublicUrl(publicUrl, up.bytes.byteLength, up.kind.mime))) {
        throw new HttpError(502, "public_url_unverified", "The image was uploaded but its public link could not be opened yet. Try the link again in a minute.", { object_path: objectPath });
      }

      deps.log({ event: "marketing_upload_ok", request_id: requestId, caller: caller.kind, object_path: objectPath, size: up.bytes.byteLength });
      return json(req, 201, {
        upload_status: "uploaded",
        request_id: requestId,
        bucket: BUCKET,
        object_path: objectPath,
        public_url: publicUrl,
        original_filename: up.originalFilename,
        mime_type: up.kind.mime,
        file_size: up.bytes.byteLength,
        created_at: createdAt,
        campaign: up.campaign || null,
        platform: up.platform || null,
        content_type: up.contentType || null,
      });
    } catch (e) {
      const err = e instanceof HttpError ? e : new HttpError(500, "internal_error", "Something went wrong. Try again.");
      deps.log({ event: "marketing_upload_failed", request_id: requestId, status: err.status, code: err.code });
      const extra: Record<string, string> = err.extra.retry_after ? { "Retry-After": String(err.extra.retry_after) } : {};
      return json(req, err.status, { ...fail(requestId, err.code, err.message), ...err.extra }, extra);
    }
  };
}

const fail = (request_id: string, code: string, message: string) => ({ upload_status: "failed", request_id, error: { code, message } });
