import { OverleafMcpError } from "./errors.js";

export function normalizeOrigin(raw: string): string {
  // Validate the authority before WHATWG URL normalization can collapse a path,
  // discard whitespace or reinterpret a backslash as a slash.
  if (/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) {
    const url = URL.parse(raw);
    if (url && (url.protocol === "https:" || /^(localhost|127\.0\.0\.1)$/i.test(url.hostname))) {
      return url.origin;
    }
  }
  throw new OverleafMcpError("INVALID_ARGS", "Expected an HTTPS origin or local HTTP origin.");
}

export function validateProfile(value: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new OverleafMcpError("INVALID_ARGS", "Invalid profile name.");
  }
  return value;
}
