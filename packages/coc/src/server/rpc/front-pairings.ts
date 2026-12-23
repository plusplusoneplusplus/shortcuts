/**
 * Phone pairing when `coc-server` owns it (`COC_STORE_OWNER_PAIRINGS=server`):
 * auth-sdk's {@link Pairings} runs there (`rust/server/src/pairings.rs` in
 * coc-native), and this is the same store over the internal channel. Every
 * call fails while the store there cannot be opened.
 */
import { internalChannel, PairingError, type InternalChannelClient, type PairingErrorKind, type PairingOptions } from '@plusplusoneplusplus/coc-native';
import { COC_PAIRING_ADAPTER, type DevTunnelPairingAdapters, type PairingStore } from '@plusplusoneplusplus/coc-native/devtunnel';

type Channel = Pick<InternalChannelClient, 'call'>;
type Answer<T> = { value: T } | { error: { kind: PairingErrorKind; message: string } };

export function createFrontPairings(options: PairingOptions, channel: Channel = internalChannel()): PairingStore {
    let opened: Promise<unknown> | undefined;
    const open = () => opened ??= channel.call('pairings', 'open', options).catch(error => {
        opened = undefined;
        throw error;
    });
    // Now, so the one-time SSH keys a crashed run left behind go at startup.
    open().catch(() => { /* the next call says why */ });
    const call = async <T>(op: string, body: object = {}): Promise<T> => {
        await open();
        const answer = await channel.call<Answer<T>>('pairings', op, body);
        if ('error' in answer) {throw new PairingError(answer.error.kind, answer.error.message);}
        return answer.value;
    };
    return {
        open: (mode, port) => call('window', { mode, port }),
        close: id => call('close', { id }),
        // coc-server ends its windows itself when it stops.
        closeAll: () => undefined,
        sweep: () => call('sweep'),
        hasOpenWindows: () => call('has-open-windows'),
        peek: secret => call('peek', { secret }),
        claim: (secret, name, publicKey, port) => call('claim', { secret, name, publicKey, port }),
        authenticate: (id, secret, mode) => call('authenticate', { id, secret, mode }),
        list: () => call('list'),
        remove: id => call('remove', { id }),
    };
}

/** CoC's pairing with the store in `coc-server`; Dev Tunnel tokens are still made here. */
export const FRONT_PAIRING_ADAPTERS: DevTunnelPairingAdapters = {
    coc: { ...COC_PAIRING_ADAPTER, create: options => createFrontPairings(options) },
};
