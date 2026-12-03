// A page's URL lives in its Rex block's label. Labels hold up to 128 characters; a longer URL is
// stored as a file on the server's machine (see files.ts), and the label holds its SHA-256.

/** Only URLs a tab can show; never whitespace or control characters (Rex trims labels, and refuses control characters). */
export function acceptableUrl(u: string): boolean {
  if (!u || u.length > 32_768 || /[\u0000-\u001f\u007f-\u009f\s]/.test(u)) return false;
  try {
    new URL(u);
    return true;
  } catch {
    return false;
  }
}

export const LABEL_MAX = 128;
const KEY = "panes:sha256:";

export async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The label for a page: the URL itself, or the key of its file when it doesn't fit. */
export async function labelFor(url: string): Promise<{ label: string; long: boolean }> {
  if (url.length <= LABEL_MAX && !url.startsWith(KEY)) return { label: url, long: false };
  return { label: KEY + (await sha256(url)), long: true };
}

/** What a block's label says: a URL, the key of a long URL's file, or neither (not a page). */
export function readLabel(label: string | undefined): { url: string } | { sha: string } | null {
  if (!label) return null;
  if (label.startsWith(KEY)) {
    const sha = label.slice(KEY.length);
    return /^[0-9a-f]{64}$/.test(sha) ? { sha } : null;
  }
  return acceptableUrl(label) ? { url: label } : null;
}
