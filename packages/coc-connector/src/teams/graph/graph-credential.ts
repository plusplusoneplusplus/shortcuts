import { TeamsAzureCliCredential } from '@plusplusoneplusplus/coc-native';
import { AuthError, NativeAddonLoadError, teamsGraphCheck } from '@plusplusoneplusplus/coc-native';
import { TeamsOperationError } from '@plusplusoneplusplus/coc-native';

export interface GraphOutboundOptions {
    acquireToken?: (signal: AbortSignal, forceRefresh?: boolean) => Promise<string>;
}

/** Delegated channel credentials are separately scoped and pinned to the selected account. */
export class GraphCredentialStore {
    private token?: string;
    private expiresAt = 0;
    private readonly acquireToken: NonNullable<GraphOutboundOptions['acquireToken']>;
    private readonly nativeCredential?: TeamsAzureCliCredential;

    constructor(
        private readonly account: { tenantId: string; objectId: string } | undefined,
        options: GraphOutboundOptions = {},
        private readonly purpose: 'read' | 'write' = 'write',
    ) {
        if (!options.acquireToken) this.nativeCredential = new TeamsAzureCliCredential('https://graph.microsoft.com');
        this.acquireToken = options.acquireToken ?? (signal => this.nativeCredential!.get(signal));
    }

    clear(): void {
        this.nativeCredential?.clear();
        this.token = undefined;
        this.expiresAt = 0;
    }

    dispose(): void {
        this.nativeCredential?.dispose();
        this.clear();
    }

    async get(signal: AbortSignal, refresh = false): Promise<string> {
        signal.throwIfAborted();
        if (!this.account) throw this.invalid(`Graph ${this.purpose === 'read' ? 'reader' : 'outbound'} requires a selected messaging tenant/object identity`);
        if (!this.nativeCredential && !refresh && this.token && this.expiresAt > Date.now() + 60_000) return this.token;
        this.token = undefined;
        this.expiresAt = 0;
        let token: string;
        let onAbort = () => {};
        try {
            token = await new Promise<string>((resolve, reject) => {
                onAbort = () => reject(this.invalid('Graph credential acquisition cancelled or timed out'));
                signal.addEventListener('abort', onAbort, { once: true });
                (this.nativeCredential ? this.nativeCredential.get(signal, refresh) : this.acquireToken(signal, refresh)).then(resolve, reject);
            });
        } catch (error) {
            if (signal.aborted) throw this.invalid('Graph credential acquisition cancelled or timed out');
            if (error instanceof NativeAddonLoadError) {
                throw new TeamsOperationError('Graph native authentication unavailable; rebuild with npm run build:native -w packages/coc-native',
                    'graph', 'unavailable', 'not-attempted');
            }
            const reason = error instanceof AuthError ? ` (${error.code})` : '';
            throw this.invalid(this.nativeCredential
                ? `Graph credential unavailable${reason}; install Azure CLI if needed and run az login on the server host with the selected messaging account, then reconnect`
                : `Graph credential unavailable${reason}; authenticate the selected messaging account and reconnect`);
        } finally {
            signal.removeEventListener('abort', onAbort);
        }
        signal.throwIfAborted();
        const check = teamsGraphCheck(token, this.account, this.purpose);
        if (check.failure) throw this.invalid(check.failure);
        if (!this.nativeCredential) {
            this.expiresAt = check.expiresAtMs;
            this.token = token;
        }
        return token;
    }

    private invalid(message: string): TeamsOperationError {
        return new TeamsOperationError(message, 'graph', 'authentication', 'not-attempted');
    }
}
