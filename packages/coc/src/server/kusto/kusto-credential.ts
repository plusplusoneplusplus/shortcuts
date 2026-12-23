import type { AccessToken, GetTokenOptions, TokenCredential } from '@azure/identity';
import {
    AuthError,
    checkKustoCluster,
    checkKustoIdentity,
    checkKustoScopes,
    MicrosoftTokenProvider,
    NativeAddonLoadError,
    type KustoAzureCliIdentity,
    type MicrosoftTokenProviderOptions,
} from '@plusplusoneplusplus/coc-native';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

export type KustoAuthConfig = NonNullable<CLIConfig['kusto']>;
export type KustoProvider = Pick<MicrosoftTokenProvider, 'getToken' | 'cancelOutstanding' | 'dispose'>;
export type KustoProviderFactory = (options: MicrosoftTokenProviderOptions) => KustoProvider;

export class KustoCredentialError extends Error {
    override readonly name = 'KustoCredentialError';
}

function checked<T>({ value, error }: { value?: T; error?: string }): T | undefined {
    if (error !== undefined) throw new KustoCredentialError(error);
    return value;
}

export function validateKustoAuthConfig(config: KustoAuthConfig): KustoAzureCliIdentity | undefined {
    return checked(checkKustoIdentity(config.azureCli));
}

/** Validate before the SDK fetches metadata or sends credentials. */
export function validateKustoCluster(clusterUrl: string): string {
    return checked(checkKustoCluster(clusterUrl))!;
}

/** Kusto supplies its metadata audience, not necessarily the cluster origin. */
export function kustoResourceFromScopes(scopes: string | string[]): string {
    return checked(checkKustoScopes(scopes))!;
}

/** Native AuthError is already redacted; preserve it rather than translating codes. */
export function kustoAuthError(error: unknown): Error {
    if (error instanceof AuthError || error instanceof KustoCredentialError) return error;
    if (error instanceof NativeAddonLoadError) {
        return new KustoCredentialError('Kusto Rust auth: native Microsoft authentication capability unavailable. Build/install the matching coc-native addon (npm run build:native -w packages/coc-native).');
    }
    return new KustoCredentialError('Kusto Rust auth: credential acquisition failed. Check the native addon and explicit host configuration.');
}

/**
 * No JS token cache: every SDK request reaches the source-pinned Rust provider.
 * The current Kusto TokenCredential contract has no force-refresh parameter.
 */
export class RustKustoCredential implements TokenCredential {
    private provider?: KustoProvider;
    private resource?: string;
    private disposed = false;
    private readonly identity: ReturnType<typeof validateKustoAuthConfig>;

    constructor(
        config: KustoAuthConfig,
        private readonly namespace: string,
        private readonly createProvider: KustoProviderFactory = options => new MicrosoftTokenProvider(options),
        private readonly diagnostic: (event: string) => void = () => {},
    ) {
        this.identity = validateKustoAuthConfig(config);
    }

    async getToken(scopes: string | string[], options?: GetTokenOptions): Promise<AccessToken> {
        if (this.disposed) throw new AuthError('Disposed');
        if (options?.abortSignal?.aborted) throw new AuthError('Cancelled');
        const resource = kustoResourceFromScopes(scopes);
        if (options?.tenantId && this.identity && options.tenantId.toLowerCase() !== this.identity.tenant.toLowerCase()) {
            throw new AuthError('AccountMismatch');
        }
        if (options?.claims || options?.enableCae || options?.proofOfPossessionOptions) {
            throw new KustoCredentialError('Kusto Rust auth: claims, CAE and proof-of-possession challenges are not supported by Azure CLI authentication.');
        }
        if (this.resource && this.resource !== resource) {
            throw new KustoCredentialError('Kusto Rust auth: SDK audience changed; rebuild the client before acquiring another target.');
        }
        try {
            if (!this.provider) {
                this.provider = this.createProvider({
                    source: 'azure-cli', refresh: 'auto',
                    azureCli: this.identity ? {
                        namespace: this.namespace,
                        account: { id: this.identity.account, tenant: this.identity.tenant },
                        subscription: this.identity.subscription,
                        resource,
                    } : { selection: 'active-account', namespace: this.namespace, resource },
                });
                this.resource = resource;
                this.diagnostic('provider-created source=azure-cli refresh=auto');
            }
            const provider = this.provider;
            const abort = (): void => provider.cancelOutstanding();
            options?.abortSignal?.addEventListener('abort', abort);
            try {
                this.diagnostic('get-token source=azure-cli');
                const result = await provider.getToken();
                if (this.disposed) throw new AuthError('Disposed');
                if (options?.abortSignal?.aborted) throw new AuthError('Cancelled');
                if (options?.tenantId && options.tenantId.toLowerCase() !== result.account.tenant.toLowerCase()) {
                    throw new AuthError('AccountMismatch');
                }
                // Native auth owns token validation, expiry, cache and refresh.
                return { token: result.accessToken, expiresOnTimestamp: result.expiresAt, tokenType: 'Bearer' };
            } finally {
                options?.abortSignal?.removeEventListener('abort', abort);
            }
        } catch (error) { throw kustoAuthError(error); }
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.provider?.dispose();
    }
}
