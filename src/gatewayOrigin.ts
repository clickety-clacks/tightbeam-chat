/** The canonical origin of an HTTP(S) Gateway address, or undefined when it is not a bare origin. */
export function canonicalGateway(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || value.includes('?') || value.includes('#') ||
        url.username || url.password ||
        url.search || url.hash || url.pathname !== '/') return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
