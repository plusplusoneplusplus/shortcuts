export function isLoopbackHost(hostname: string): boolean {
    return hostname === 'localhost'
        || hostname.endsWith('.localhost')
        || hostname === '[::1]'
        || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/** Whether an HTTP(S) address targets this machine. */
export function isLoopbackUrl(url: string | undefined): boolean {
    if (url === undefined || !URL.canParse(url)) return false;
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) && isLoopbackHost(parsed.hostname);
}
