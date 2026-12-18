// Pure validation helpers for the marketing image pipeline.
// No network, no environment access: safe to unit-test in isolation.

export const BUCKET = "marketing-assets";
export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB, same as the bucket limit
// Multipart framing and the text fields add a little on top of the file itself.
export const MAX_REQUEST_BYTES = MAX_FILE_BYTES + 64 * 1024;

export const PLATFORMS = [
  "instagram",
  "instagram_carousel",
  "instagram_story",
  "youtube_community",
] as const;

export type ImageKind = { mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" };

/** Detect the real image type from the file's first bytes. Extensions and client MIME types are ignored. */
export function sniffImage(b: Uint8Array): ImageKind | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length >= 8 && png.every((v, i) => b[i] === v)) return { mime: "image/png", ext: "png" };
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // RIFF
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 // WEBP
  ) return { mime: "image/webp", ext: "webp" };
  return null;
}

/** Client MIME types that are compatible with a detected type (empty / generic is allowed). */
export function declaredTypeMatches(declared: string, detected: ImageKind): boolean {
  const d = (declared || "").toLowerCase().split(";")[0].trim();
  if (!d || d === "application/octet-stream") return true;
  if (d === detected.mime) return true;
  return detected.mime === "image/jpeg" && (d === "image/jpg" || d === "image/pjpeg");
}

/** Lower-case slug of [a-z0-9-], never empty, never containing path characters. */
export function slug(input: unknown, max = 40): string {
  return String(input ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

/** Original filename kept as metadata only (never used in the storage path). */
export function cleanOriginalName(input: unknown): string {
  const base = String(input ?? "").split(/[\\/]/).pop() ?? "";
  // deno-lint-ignore no-control-regex
  return base.replace(/[\u0000-\u001f\u007f<>"]/g, "").trim().slice(0, 120);
}

/** Free-text field: strip control characters (newlines kept for captions) and cap the length. */
export function cleanText(input: unknown, max: number, keepNewlines = false): string {
  const s = String(input ?? "");
  // deno-lint-ignore no-control-regex
  const re = keepNewlines ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  return s.replace(re, "").trim().slice(0, max);
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * campaigns/YYYY/MM/<campaign>-<YYYYMMDDHHMMSS>-<uuid>.<ext>
 * Every character comes from the server (slug, clock, random UUID), so traversal is impossible.
 */
export function buildObjectPath(kind: ImageKind, campaign: string, now: Date, uuid: string): string {
  const y = now.getUTCFullYear(), m = pad(now.getUTCMonth() + 1);
  const stamp = `${y}${m}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const prefix = slug(campaign) || "creative";
  return `campaigns/${y}/${m}/${prefix}-${stamp}-${uuid.toLowerCase()}.${kind.ext}`;
}

export const OBJECT_PATH_RE =
  /^campaigns\/\d{4}\/\d{2}\/[a-z0-9-]{1,40}-\d{14}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

/** Constant-time string comparison for secrets. */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
