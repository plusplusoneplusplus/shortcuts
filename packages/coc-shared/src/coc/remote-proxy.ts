import { REMOTE_PROXY_PREFIX } from './generated-reference-types';
export { REMOTE_PROXY_PREFIX } from './generated-reference-types';

/** A registered endpoint is a transport locator, never permission to contact an arbitrary URL. */


/** Keep clone identities unchanged; only non-loopback viewers need the owning server's relay. */
export function dashboardRemoteBaseUrl(baseUrl: string, pageOrigin?: string): string {
    if (!pageOrigin) {return baseUrl.replace(/\/+$/, '');}
    const page = new URL(pageOrigin);
    if (['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)) {return baseUrl.replace(/\/+$/, '');}
    const base = baseUrl.replace(/\/+$/, '');
    if (base === page.origin || base.startsWith(`${page.origin}${REMOTE_PROXY_PREFIX}`)) {return base;}
    return `${page.origin}${REMOTE_PROXY_PREFIX}${encodeURIComponent(base)}`;
}

/** Strictly decode one relay hop. Nested relays and non-CoC endpoints are not targets. */
export function parseRemoteProxyPath(url: string): { endpoint: string; path: string } | undefined {
    const match = /^\/remote\/([^/]+)(\/(?:rpc\/coc\.v1\.[A-Za-z]+Service\/[A-Za-z]+|api\/[^?#]*|ws(?:\/[^?#]*)?)(?:\?[^#]*)?)$/.exec(url);
    if (!match) {return undefined;}
    try {
        const endpoint = decodeURIComponent(match[1]);
        const target = new URL(endpoint);
        if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.search || target.hash) {return undefined;}
        const path = match[2];
        const decoded = decodeURIComponent(path.split('?')[0]);
        if (decoded.includes('\\') || decoded.split('/').some(part => part === '.' || part === '..')) {return undefined;}
        if (new URL(path, 'http://relay.invalid').pathname !== path.split('?')[0]) {return undefined;}
        return { endpoint, path };
    } catch {
        return undefined;
    }
}
