// Check the original shape before URL can normalize away paths or empty delimiters.
export function codexGatewayOrigin(value: string): string | undefined {
  if (!/^https:\/\/[^\s/@?#\\]+\/?$/i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.href === `${url.origin}/`)
      return url.origin;
  } catch {
    // Callers report a fixed configuration category, never the supplied URL.
  }
  return undefined;
}
