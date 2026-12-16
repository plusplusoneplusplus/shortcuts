/**
 * GitHub sign-in over the OAuth device flow, and token checks, with plain
 * REST calls (no gh CLI). The device flow needs only a client id: the user
 * approves a short code on GitHub, so it works the same on a remote server.
 */

export type AccountsFetch = (url: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect?: 'follow' | 'manual' | 'error';
}) => Promise<AccountsFetchResponse>;

export interface AccountsFetchResponse {
    ok: boolean;
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
    text(): Promise<string>;
}

/** Scopes CoC asks for: clone/push/PRs, org membership for org repos, workflow files. */
export const DEFAULT_GITHUB_SCOPES = ['repo', 'read:org', 'workflow'];

const TIMEOUT_MS = 15_000;

export function githubApiBase(host: string): string {
    return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

export interface GitHubDeviceCode {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    /** Seconds until the code expires. */
    expiresIn: number;
    /** Minimum seconds between polls. */
    interval: number;
}

export type GitHubDevicePoll =
    | { state: 'pending'; interval?: number }
    | { state: 'approved'; token: string; scopes: string[] }
    | { state: 'expired' }
    | { state: 'denied' }
    | { state: 'error'; message: string };

export interface GitHubAccountUser {
    login: string;
    name?: string;
    avatarUrl?: string;
    scopes: string[];
}

export class GitHubAuthError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'GitHubAuthError';
    }
}

async function postForm(fetchImpl: AccountsFetch, url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok && typeof body.error !== 'string') {
        throw new GitHubAuthError(`GitHub sign-in request failed (HTTP ${response.status}).`, response.status);
    }
    return body;
}

/** Start a device-flow sign-in. */
export async function startGitHubDeviceFlow(options: {
    clientId: string;
    host?: string;
    scopes?: string[];
    fetch?: AccountsFetch;
}): Promise<GitHubDeviceCode> {
    const host = options.host ?? 'github.com';
    const body = await postForm(options.fetch ?? fetch, `https://${host}/login/device/code`, {
        client_id: options.clientId,
        scope: (options.scopes ?? DEFAULT_GITHUB_SCOPES).join(' '),
    });
    if (typeof body.error === 'string') {
        // `device_flow_disabled` / `incorrect_client_credentials` mean the OAuth App is not set up.
        throw new GitHubAuthError(`GitHub refused the sign-in: ${String(body.error_description ?? body.error)}`);
    }
    if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || typeof body.verification_uri !== 'string') {
        throw new GitHubAuthError('GitHub returned an invalid device code response.');
    }
    return {
        deviceCode: body.device_code,
        userCode: body.user_code,
        verificationUri: body.verification_uri,
        expiresIn: Number(body.expires_in) || 900,
        interval: Number(body.interval) || 5,
    };
}

/** Ask once whether the user approved the code. Callers wait `interval` seconds between polls. */
export async function pollGitHubDeviceFlow(options: {
    clientId: string;
    deviceCode: string;
    host?: string;
    fetch?: AccountsFetch;
}): Promise<GitHubDevicePoll> {
    const host = options.host ?? 'github.com';
    let body: Record<string, unknown>;
    try {
        body = await postForm(options.fetch ?? fetch, `https://${host}/login/oauth/access_token`, {
            client_id: options.clientId,
            device_code: options.deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        });
    } catch (error) {
        return { state: 'error', message: error instanceof Error ? error.message : String(error) };
    }
    if (typeof body.access_token === 'string' && body.access_token) {
        const scopes = typeof body.scope === 'string' ? body.scope.split(/[ ,]+/).filter(Boolean) : [];
        return { state: 'approved', token: body.access_token, scopes };
    }
    switch (body.error) {
        case 'authorization_pending': return { state: 'pending' };
        case 'slow_down': return { state: 'pending', interval: Number(body.interval) || undefined };
        case 'expired_token': return { state: 'expired' };
        case 'access_denied': return { state: 'denied' };
        default: return { state: 'error', message: String(body.error_description ?? body.error ?? 'Unknown response') };
    }
}

/** Who a token belongs to. Throws `GitHubAuthError` with status 401 for a revoked or bad token. */
export async function fetchGitHubUser(options: { token: string; host?: string; fetch?: AccountsFetch }): Promise<GitHubAccountUser> {
    const response = await (options.fetch ?? fetch)(`${githubApiBase(options.host ?? 'github.com')}/user`, {
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${options.token}`,
            'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new GitHubAuthError(
            response.status === 401 ? 'The GitHub token is invalid or was revoked.' : `GitHub /user failed (HTTP ${response.status}).`,
            response.status,
        );
    }
    const body = await response.json() as Record<string, unknown>;
    if (typeof body.login !== 'string') throw new GitHubAuthError('GitHub /user returned no login.');
    const scopes = (response.headers.get('x-oauth-scopes') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return {
        login: body.login,
        name: typeof body.name === 'string' && body.name ? body.name : undefined,
        avatarUrl: typeof body.avatar_url === 'string' ? body.avatar_url : undefined,
        scopes,
    };
}
