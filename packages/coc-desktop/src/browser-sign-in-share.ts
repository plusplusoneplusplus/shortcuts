import { browserApprovalSite } from '@plusplusoneplusplus/coc-native';
import type { BrowserStreamCookie } from '@plusplusoneplusplus/coc-shared/coc';

/** What the dashboard gets to pass on to a server, after the user agreed in a native dialog. */
export type BrowserSignInShareResult =
    | { ok: true; site: string; url: string; cookies: BrowserStreamCookie[] }
    | { ok: false; reason: string; message?: string };

/** The site whose sign-in a page can share: https only, and never a page of this computer. */
export function shareableSite(url: string | undefined): string | null {
    return url?.startsWith('https:') ? browserApprovalSite(url) : null;
}

function ofSite(domain: string, site: string): boolean {
    const host = domain.replace(/^\./, '').toLowerCase();
    return host === site || host.endsWith(`.${site}`);
}

interface CdpCookie extends Omit<BrowserStreamCookie, 'expires'> {
    expires: number;
    session: boolean;
    partitionKey?: unknown;
}

/** The site's cookies in a Chromium engine. Partitioned ones belong to an embedding page and stay here. */
export async function cdpSiteCookies(cdp: (method: string) => Promise<unknown>, site: string): Promise<BrowserStreamCookie[]> {
    const { cookies } = await cdp('Network.getAllCookies') as { cookies: CdpCookie[] };
    return cookies.filter(cookie => ofSite(cookie.domain, site) && !cookie.partitionKey)
        .map(({ name, value, domain, path, secure, httpOnly, sameSite, session, expires }) => ({
            name, value, domain, path, secure, httpOnly, ...(sameSite ? { sameSite } : {}), ...(session ? {} : { expires }),
        }));
}

/** The reply of the native helper's `site-cookies`. */
export interface NativeSiteCookies {
    cookies: (Omit<BrowserStreamCookie, 'sameSite' | 'expires'> & { sameSite: 'lax' | 'strict' | null; expirationDate: number | null })[];
}

export function nativeSiteCookies({ cookies }: NativeSiteCookies): BrowserStreamCookie[] {
    return cookies.map(({ name, value, domain, path, secure, httpOnly, sameSite, expirationDate }) => ({
        name, value, domain, path, secure, httpOnly,
        ...(sameSite ? { sameSite: sameSite === 'lax' ? 'Lax' as const : 'Strict' as const } : {}),
        ...(expirationDate === null ? {} : { expires: expirationDate }),
    }));
}
