export type SourceAttribution = { name: string; url: string };

const SOURCES: Record<string, { name: string; hosts: string[]; required: boolean }> = {
  "remoteok-api": { name: "Remote OK", hosts: ["remoteok.com", "www.remoteok.com"], required: true },
  "himalayas-remote-jobs": { name: "Himalayas", hosts: ["himalayas.app", "www.himalayas.app"], required: true },
  "hn-who-is-hiring": { name: "Hacker News", hosts: ["news.ycombinator.com"], required: false },
};

export function requiresSourceAttribution(sourceId: string): boolean {
  return SOURCES[sourceId]?.required === true;
}

/** Keep the publisher's original URL, with no credentials, unsafe scheme, or host substitution. */
export function sourceAttribution(sourceId: unknown, rawUrl: unknown): SourceAttribution | null {
  if (typeof sourceId !== "string" || typeof rawUrl !== "string" ||
      /[\u0000-\u0020\u007f]/.test(rawUrl)) return null;
  const source = SOURCES[sourceId];
  if (!source) return null;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password ||
        (url.port && url.port !== "443") || !source.hosts.includes(url.hostname.toLowerCase())) return null;
    return { name: source.name, url: rawUrl };
  } catch { return null; }
}
