const masked = "[REDACTED]";
const secretKey =
  /^(?:credential|(?:set[-_]?)?cookies?|authorization|proxy-authorization|overleaf_session2|overleaf\.sid|sharelatex\.sid|gclb|cf_clearance|.*(?:token|secret|password|signature|csrf)|sig|x-(?:amz|goog)-credential)$/i;

export function redact(text: string): string {
  return text
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1" + masked + "@")
    .replace(/(\b(?:(?:set-)?cookie|(?:proxy-)?authorization)\s*[:=])[^\r\n]*/gi, "$1 " + masked)
    .replace(/<(?:meta|input)\b[^<>]*>/gi, tag => (/csrf/i.test(tag) ? masked : tag))
    .replace(
      /([?&](?:x-(?:amz|goog)-(?:credential|signature|security-token)|awsaccesskeyid|policy|key-pair-id)=)[^&\s"'#]*/gi,
      "$1" + masked,
    )
    // Match vendor-prefixed token keys. Colons inside LaTeX identifiers
    // such as {fig:token:loss} are not diagnostic field separators.
    .replace(
      /(["']?(?:overleaf_session2|overleaf\.sid|sharelatex\.sid|gclb|cf_clearance|(?:set-)?cookie|authorization|(?:x[-_]?)?_?csrf(?:[-_]?token)?|(?<![\w:{-])[\w-]*token|token(?=["']?\s*=)|password|secret|(?:x-(?:amz|goog)-)?signature|sig)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&,"']+)/gi,
      "$1" + masked,
    );
}

// Sanitize structured metadata before serializing, including headers and error objects.
export function redactMetadata(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "function") return undefined;
  if (typeof value === "string") return redact(value);
  if (typeof value === "bigint") return value.toString();
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (value instanceof Error) return redact(value.message);
  if (Array.isArray(value)) return value.map(item => redactMetadata(item, seen));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      redact(key),
      secretKey.test(key) ? masked : redactMetadata(item, seen),
    ]),
  );
}
