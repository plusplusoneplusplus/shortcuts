/**
 * Repo URL parsing for sandboxes.
 *
 * A sandbox host clones any URL its own Git can reach, but only network
 * URLs: `https://`, `http://`, `ssh://` and scp-style `user@host:path`.
 * Local paths, `file://`, `ext::` and other transports are refused so a
 * request can never make the host read its own folders or run a helper.
 *
 * The parsed form also gives a stable on-disk key for the shared clone
 * (`<host>/<path segments>`) and a short repo name for the sandbox folder.
 */

export interface ParsedRepoUrl {
    /**
     * The URL to clone, trimmed. It is the URL as given, except that an
     * Azure DevOps ref-view segment (`_git/_optimized/` or `_git/_full/`) is
     * removed, see {@link canonicalAdoCloneUrl}.
     */
    url: string;
    /** Lowercased host, without user or port. */
    host: string;
    /** Path segments without a trailing `.git`, e.g. `['owner', 'repo']`. */
    segments: string[];
    /** Last segment: the repo's folder name. */
    name: string;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const SCP_LIKE = /^([A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/;

function hasControlOrSpace(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) {return true;}
    }
    return false;
}

/** Azure DevOps hosts whose repo URLs have the `/_git/` form. */
function isAdoHttpHost(host: string): boolean {
    return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
}

/**
 * Azure DevOps serves the same repo under `_git/_optimized/<repo>` (Limited
 * Refs: only the branches that matter to the caller) and `_git/_full/<repo>`
 * (every ref), and a developer's own `origin` often uses one of them. Those
 * paths are views for interactive clones: Git's first request (the ref list)
 * succeeds on them, but the pack download that follows can fail with
 * `RPC failed; HTTP 404`, which is how a sandbox clone of such a URL fails
 * even with a valid sign-in. The sandbox clones the plain `_git/<repo>` URL,
 * which is the same repository, and keys its shared clone on it.
 */
export function canonicalAdoCloneUrl(url: string): string {
    return url.replace(/(\/_git)\/_(?:optimized|full)(?=\/[^/?#])/i, '$1');
}

function splitPath(rawPath: string): string[] | undefined {
    const segments = rawPath
        .replace(/[?#].*$/, '')
        .split('/')
        .filter(s => s.length > 0)
        .map(s => { try { return decodeURIComponent(s); } catch { return s; } });
    if (segments.length === 0) {return undefined;}
    const last = segments.length - 1;
    segments[last] = segments[last].replace(/\.git$/i, '');
    if (segments.some(s => !SAFE_SEGMENT.test(s) || s === '.' || s === '..' || s.length === 0)) {return undefined;}
    return segments;
}

/**
 * Parse a sandbox repo URL. Returns an error message for anything that is
 * not a network Git URL with a plain path.
 */
export function parseSandboxRepoUrl(input: unknown): { ok: true; value: ParsedRepoUrl } | { ok: false; error: string } {
    if (typeof input !== 'string' || input.trim().length === 0) {
        return { ok: false, error: 'repo url is required' };
    }
    let url = input.trim();
    if (url.length > 2048) {return { ok: false, error: 'repo url is too long' };}
    if (hasControlOrSpace(url)) {return { ok: false, error: 'repo url must not contain spaces or control characters' };}
    if (url.startsWith('-')) {return { ok: false, error: 'repo url must not start with "-"' };}
    if (url.includes('::')) {return { ok: false, error: 'repo url transports such as ext:: are not allowed' };}

    let host: string | undefined;
    let rawPath: string | undefined;

    const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
    if (scheme) {
        if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') {
            return { ok: false, error: `repo url scheme "${scheme}" is not allowed; use https, ssh or git@host:path` };
        }
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return { ok: false, error: 'repo url is not a valid URL' };
        }
        host = parsed.hostname.toLowerCase();
        if (isAdoHttpHost(host)) {
            url = canonicalAdoCloneUrl(url);
            parsed = new URL(url);
        }
        rawPath = parsed.pathname;
    } else {
        const scp = SCP_LIKE.exec(url);
        // A single-letter "host" is a Windows drive (C:\repo or C:/repo).
        if (!scp || scp[2].length < 2) {
            return { ok: false, error: 'repo url must be https://, ssh:// or git@host:path; local paths are not allowed' };
        }
        host = scp[2].toLowerCase();
        rawPath = scp[3];
    }

    if (!host || !/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.startsWith('-')) {
        return { ok: false, error: 'repo url has no valid host' };
    }
    const segments = splitPath(rawPath ?? '');
    if (!segments) {return { ok: false, error: 'repo url has no valid repository path' };}

    return { ok: true, value: { url, host, segments, name: segments[segments.length - 1] } };
}
