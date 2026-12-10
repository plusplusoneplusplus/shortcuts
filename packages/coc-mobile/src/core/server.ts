/**
 * Which CoC server the app shows, and how its URL is entered. Pure
 * TypeScript, no React Native, so it is unit-tested with vitest.
 */

/**
 * Dev Tunnels shows a one-time "you are connecting to a developer tunnel"
 * page to browsers; this request header skips it (Dev Tunnels security docs).
 */
export const SKIP_TUNNEL_WARNING_HEADERS = { 'X-Tunnel-Skip-AntiPhishing-Page': 'True' } as const;

/**
 * Normalize what the user typed or opened: a URL (scheme optional; `http`
 * for loopback and LAN hosts, `https` otherwise) or a `coc://connect?url=…`
 * link. Returns the server URL without a trailing slash.
 */
export function parseServerUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error('Enter the server URL.');

  if (raw.toLowerCase().startsWith('coc://')) {
    const url = new URL(raw.replace(/^coc:\/\//i, 'https://link/')).searchParams.get('url');
    if (!url) throw new Error('The link has no server URL.');
    return parseServerUrl(url);
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${defaultScheme(raw)}://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The server URL must start with http:// or https://.');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/** Host shown in the app bar, e.g. `my-pc-4000.usw2.devtunnels.ms`. */
export function serverLabel(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl;
  }
}

/**
 * Whether a link the dashboard opens in a new window should leave the app
 * for the system browser. Dashboard pages and the tunnel sign-in redirects
 * load in place; anything else (GitHub PRs, docs) opens outside.
 */
export function opensExternally(targetUrl: string, serverUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return true;
  return target.origin !== new URL(serverUrl).origin;
}

function defaultScheme(hostAndRest: string): 'http' | 'https' {
  const host = hostAndRest.split(/[/:]/)[0].toLowerCase();
  const local = host === 'localhost'
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || host.endsWith('.local');
  return local ? 'http' : 'https';
}
