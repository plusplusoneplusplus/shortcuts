import { loadNativeSdksAddon, NativeAddonLoadError } from './loader';

interface NativeLookup {
    cancel(): void;
    run(): Promise<string>;
}

interface AzureCliAddon {
    NativeAzureCliUserLookup: new () => NativeLookup;
}

function addon(): AzureCliAddon {
    const native = loadNativeSdksAddon() as Partial<AzureCliAddon>;
    if (typeof native.NativeAzureCliUserLookup !== 'function') {
        throw new NativeAddonLoadError(
            '@plusplusoneplusplus/coc-native: the SDK addon does not export the Azure CLI user lookup.\n' +
                'The binary predates it — rebuild it with `npm run build:native:sdks -w packages/coc-native`.',
        );
    }
    return native as AzureCliAddon;
}

/**
 * Object id of the user `az` is signed in as. Rejects with the message
 * `IdentityVerificationFailed` on any failure, including cancellation and the
 * 30 second deadline.
 */
export async function azureCliSignedInUserId(signal: AbortSignal): Promise<string> {
    const lookup = new (addon().NativeAzureCliUserLookup)();
    const abort = () => lookup.cancel();
    signal.addEventListener('abort', abort, { once: true });
    try {
        if (signal.aborted) abort();
        return await lookup.run();
    } finally {
        signal.removeEventListener('abort', abort);
    }
}
