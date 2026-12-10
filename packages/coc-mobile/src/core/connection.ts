/**
 * How the app reaches one CoC server: a base URL plus, for a private Dev
 * Tunnel, a connect-scope tunnel token. Pure TypeScript, no React Native.
 */

export interface ServerConnection {
  /** Origin of the CoC server, e.g. `https://abc-4000.usw2.devtunnels.ms`. No trailing slash. */
  baseUrl: string;
  /** Dev Tunnel connect token (`devtunnel token <id> --scopes connect`). */
  tunnelToken?: string;
}

/** Header Dev Tunnels reads for access tokens; it leaves `Authorization` to the app. */
export const TUNNEL_AUTH_HEADER = 'X-Tunnel-Authorization';

export function tunnelHeaders(connection: Pick<ServerConnection, 'tunnelToken'>): Record<string, string> {
  const token = connection.tunnelToken?.trim();
  if (!token) return {};
  return { [TUNNEL_AUTH_HEADER]: token.startsWith('tunnel ') ? token : `tunnel ${token}` };
}

/**
 * Parse what the user typed or scanned. Accepts a bare URL (scheme optional,
 * `http` assumed for loopback/LAN hosts, `https` otherwise) or a pairing link
 * `coc://connect?url=<server>&token=<tunnel token>` for QR codes.
 */
export function parseConnection(input: string, token?: string): ServerConnection {
  const raw = input.trim();
  if (!raw) throw new Error('Enter the server URL.');

  if (raw.toLowerCase().startsWith('coc://')) {
    const pairing = new URL(raw.replace(/^coc:\/\//i, 'https://pairing/'));
    const url = pairing.searchParams.get('url');
    if (!url) throw new Error('Pairing link has no server URL.');
    return parseConnection(url, pairing.searchParams.get('token') ?? token);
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
  const trimmedToken = token?.trim();
  return {
    baseUrl: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`,
    ...(trimmedToken ? { tunnelToken: trimmedToken } : {}),
  };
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
