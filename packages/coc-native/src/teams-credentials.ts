import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

export interface TeamsIc3Claims {
    expiresAtMs: number;
    objectId?: string;
    tenantId?: string;
    displayName?: string;
}

export interface TeamsGraphCheck {
    /** Set when the token is unusable; safe to show. */
    failure?: string;
    expiresAtMs: number;
}

interface CredentialAddon {
    teamsIc3Claims?(token: string, nowMs: number): TeamsIc3Claims | null;
    teamsGraphCheck?(token: string, nowMs: number, tenantId: string, objectId: string, purpose: string): TeamsGraphCheck;
}

function addon(): Required<CredentialAddon> {
    const native = loadNativeSdksAddon() as CredentialAddon;
    if (typeof native.teamsIc3Claims !== 'function' || typeof native.teamsGraphCheck !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Teams credential checks.\n' +
                'The binary predates them — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as Required<CredentialAddon>;
}

/** Claims of an IC3-audience token; `null` when malformed, for another audience, or about to expire. */
export function teamsIc3Claims(token: string, nowMs = Date.now()): TeamsIc3Claims | null {
    return addon().teamsIc3Claims(token, nowMs) ?? null;
}

/** Checks a Graph token against the selected account and the scope `purpose` needs. */
export function teamsGraphCheck(
    token: string, account: { tenantId: string; objectId: string }, purpose: 'read' | 'write', nowMs = Date.now(),
): TeamsGraphCheck {
    return addon().teamsGraphCheck(token, nowMs, account.tenantId, account.objectId, purpose);
}
