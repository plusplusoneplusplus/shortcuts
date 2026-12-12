/**
 * Azure DevOps accounts come from the Azure CLI: CoC lists the accounts `az`
 * already holds and asks it for tokens per account, but never stores tokens.
 */

/** Runs `az` with arguments and returns stdout; rejects on a non-zero exit. */
export type AzRunner = (args: string[]) => Promise<string>;

export interface AzureCliAccount {
    /** User principal name (`alice@contoso.com`). */
    upn: string;
    tenant: string;
    /** Subscription entry (or tenant-level entry) to ask tokens with. */
    subscription: string;
    /** Subscription or tenant display name, for the picker. */
    label?: string;
    /** The entry `az account set` currently points at. */
    isActive: boolean;
}

interface AzAccountEntry {
    id?: unknown;
    tenantId?: unknown;
    name?: unknown;
    isDefault?: unknown;
    user?: { name?: unknown; type?: unknown };
}

/**
 * Parse `az account list --all --output json` into one entry per user + tenant.
 * Service principals and managed identities are skipped (ADO sign-in is per user).
 */
export function parseAzAccountList(stdout: string): AzureCliAccount[] {
    let entries: unknown;
    try { entries = JSON.parse(stdout); } catch { return []; }
    if (!Array.isArray(entries)) return [];
    const byKey = new Map<string, AzureCliAccount>();
    for (const raw of entries as AzAccountEntry[]) {
        if (!raw || raw.user?.type !== 'user') continue;
        if (typeof raw.user.name !== 'string' || typeof raw.tenantId !== 'string' || typeof raw.id !== 'string') continue;
        const key = `${raw.user.name.toLowerCase()}|${raw.tenantId.toLowerCase()}`;
        const isActive = raw.isDefault === true;
        const existing = byKey.get(key);
        if (existing && !isActive) continue;
        byKey.set(key, {
            upn: raw.user.name,
            tenant: raw.tenantId,
            subscription: raw.id,
            label: typeof raw.name === 'string' ? raw.name : undefined,
            isActive: isActive || (existing?.isActive ?? false),
        });
    }
    return [...byKey.values()];
}

export async function listAzureCliAccounts(run: AzRunner): Promise<AzureCliAccount[]> {
    return parseAzAccountList(await run(['account', 'list', '--all', '--output', 'json']));
}

/**
 * Pull the device code out of `az login --use-device-code` output:
 * "To sign in, use a web browser to open the page https://microsoft.com/devicelogin
 * and enter the code ABCD1234 to authenticate."
 */
export function parseAzDeviceCodeMessage(text: string): { verificationUri: string; userCode: string } | null {
    const m = text.match(/(https:\/\/\S*devicelogin\S*)\s+and enter the code\s+([A-Z0-9-]+)/i);
    return m ? { verificationUri: m[1].replace(/[.,]$/, ''), userCode: m[2] } : null;
}
