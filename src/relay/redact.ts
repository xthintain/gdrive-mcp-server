/**
 * Everything written to durable surfaces (feedback.md, automation.log, status
 * events, tool output) passes through here so a git token can never leak into
 * Google Drive.
 */

const TOKEN_PATTERNS: Array<[RegExp, string]> = [
  // https://x-access-token:TOKEN@github.com/...
  [/x-access-token:[^@\s/]+@/gi, "x-access-token:***@"],
  // https://user:TOKEN@host
  [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1***:***@"],
  // classic + fine-grained GitHub tokens
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "gh*_***"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_***"],
  // Authorization headers echoed by tooling
  [/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1***"],
  // base64(x-access-token:TOKEN) as used by git's http.extraheader
  [/(Basic\s+)[A-Za-z0-9+/]{16,}={0,2}/gi, "$1***"],
];

/** The literal token plus the encodings it can appear in (base64 extraheader). */
export function tokenVariants(token: string | undefined): string[] {
  if (!token) return [];
  return [token, Buffer.from(`x-access-token:${token}`).toString("base64")];
}

export function redactSecrets(text: string, extraSecrets: Array<string | undefined> = []): string {
  let out = text;
  for (const secret of extraSecrets) {
    if (!secret || secret.length < 6) continue;
    out = out.split(secret).join("***");
  }
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Truncate to `maxBytes` (UTF-8), keeping the head and the tail. */
export function capText(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  const half = Math.max(1024, Math.floor(maxBytes / 2));
  const head = buffer.subarray(0, half).toString("utf8");
  const tail = buffer.subarray(buffer.byteLength - half).toString("utf8");
  const omitted = buffer.byteLength - half * 2;
  return `${head}\n\n... [${omitted} bytes omitted] ...\n\n${tail}`;
}
