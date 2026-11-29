import { execFile } from 'node:child_process';
import { AuthError, MicrosoftTokenProvider, type TeamsIc3CredentialProvider } from '@plusplusoneplusplus/coc-native';

export const TEAMS_AZURE_CLI_TIMEOUT_MS = 30_000;

/** One source-pinned Azure CLI provider per connection and resource. */
export class TeamsAzureCliCredential {
    private provider?: MicrosoftTokenProvider;
    private disposed = false;
    private refreshRequired = false;
    private generation = 0;
    private pending = 0;

    constructor(private readonly resource: string) {}

    async getCredential({ signal, forceRefresh }: Parameters<TeamsIc3CredentialProvider['getCredential']>[0]) {
        await this.acquire(signal, forceRefresh);
        const args = ['ad', 'signed-in-user', 'show', '--query', 'id', '--output', 'tsv', '--only-show-errors'];
        const userId = await new Promise<string>((resolve, reject) => {
            execFile(process.platform === 'win32' ? 'cmd.exe' : 'az',
                process.platform === 'win32' ? ['/d', '/s', '/c', `az ${args.join(' ')}`] : args,
                { signal, timeout: TEAMS_AZURE_CLI_TIMEOUT_MS, maxBuffer: 16 * 1024, windowsHide: true },
                (error, stdout) => error ? reject(new AuthError('IdentityVerificationFailed')) : resolve(stdout.trim()));
        });
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
            throw new AuthError('IdentityVerificationFailed');
        }
        // Bracket the Teams object lookup with SDK checks of the selected CLI account.
        const token = await this.acquire(signal);
        return { token: token.accessToken, expiresAtMs: token.expiresAt,
            tenantId: token.account.tenant, userId };
    }

    async get(signal: AbortSignal, forceRefresh = false): Promise<string> {
        return (await this.acquire(signal, forceRefresh)).accessToken;
    }

    private async acquire(signal: AbortSignal, forceRefresh = false) {
        signal.throwIfAborted();
        if (this.disposed) throw new AuthError('Disposed');
        const provider = this.provider ??= new MicrosoftTokenProvider({
            source: 'azure-cli', refresh: 'auto', timeoutMs: TEAMS_AZURE_CLI_TIMEOUT_MS,
            azureCli: {
                selection: 'active-account', namespace: 'teams', resource: this.resource,
            },
        });
        this.pending++;
        let abort = () => {};
        const cancelled = new Promise<never>((_, reject) => {
            abort = () => {
                reject(new AuthError('Cancelled'));
            };
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
        });
        try {
            const generation = this.generation;
            const token = await Promise.race([
                provider.getToken({ forceRefresh: forceRefresh || this.refreshRequired }), cancelled,
            ]);
            signal.throwIfAborted();
            if (this.disposed) throw new AuthError('Disposed');
            if (generation === this.generation) this.refreshRequired = false;
            return token;
        } finally {
            signal.removeEventListener('abort', abort);
            if (--this.pending === 0 && signal.aborted) provider.cancelOutstanding();
        }
    }

    clear(): void {
        this.generation++;
        this.refreshRequired = true;
    }

    dispose(): void {
        this.disposed = true;
        this.provider?.dispose();
        this.provider = undefined;
    }
}
