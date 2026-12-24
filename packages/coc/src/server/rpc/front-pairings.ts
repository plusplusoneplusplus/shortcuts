/**
 * Phone pairing when `coc-server` owns it (`COC_STORE_OWNER_PAIRINGS=server`):
 * auth-sdk's {@link Pairings} runs there (`rust/server/src/pairings.rs` in
 * coc-native), and this is the same store over the internal channel. What a
 * phone calls is handed on whole ({@link FrontPairings.phones}). Every call
 * fails while the store there cannot be opened.
 */
import { fromJsonString, toJsonString, type DescMethodUnary, type MessageShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import {
    ServerService, type CreateDeviceRequest, type CreateDeviceResponse, type RenewTunnelAccessRequest, type RenewTunnelAccessResponse,
} from '@plusplusoneplusplus/coc-api';
import { internalChannel, PairingError, type InternalChannelClient, type PairingErrorKind, type PairingOptions } from '@plusplusoneplusplus/coc-native';
import { COC_PAIRING_ADAPTER, type DevTunnelPairingAdapters, type PairingStore } from '@plusplusoneplusplus/coc-native/devtunnel';

type Channel = Pick<InternalChannelClient, 'call'>;
/** Making a Dev Tunnel token runs the `devtunnel` tool up to six times, each at most 30 s, and asks its service. */
const PHONE_CALL_TIMEOUT_MS = 240_000;

/** The store, and the calls of a phone that the gate let in. */
export interface FrontPairings extends PairingStore {
    phones: {
        createDevice(request: CreateDeviceRequest): Promise<CreateDeviceResponse>;
        renewTunnelAccess(request: RenewTunnelAccessRequest): Promise<RenewTunnelAccessResponse>;
    };
}

type Answer<T> = { value: T } | { error: { kind: PairingErrorKind; message: string } };

export function createFrontPairings(options: PairingOptions, channel: Channel = internalChannel()): FrontPairings {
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
    const phone = <M extends DescMethodUnary>(method: M) => async (request: MessageShape<M['input']>): Promise<MessageShape<M['output']>> => {
        await open();
        const body = { method: method.name, request: toJsonString(method.input, request) };
        const answer = await channel.call<string | { code: string; message: string }>('pairings', 'call', body, PHONE_CALL_TIMEOUT_MS);
        if (typeof answer !== 'string') {throw new ConnectError(answer.message, codeFromString(answer.code) ?? Code.Internal);}
        return fromJsonString(method.output, answer, { ignoreUnknownFields: true }) as MessageShape<M['output']>;
    };
    const handedOn = (): never => { throw new Error('coc-server answers the phones it owns'); };
    return {
        phones: {
            createDevice: phone(ServerService.method.createDevice),
            renewTunnelAccess: phone(ServerService.method.renewTunnelAccess),
        },
        open: (mode, port) => call('window', { mode, port }),
        close: id => call('close', { id }),
        // coc-server ends its windows itself when it stops.
        closeAll: () => undefined,
        sweep: () => call('sweep'),
        hasOpenWindows: () => call('has-open-windows'),
        peek: handedOn,
        claim: handedOn,
        authenticate: handedOn,
        list: () => call('list'),
        remove: id => call('remove', { id }),
    };
}

/** Whether `coc-server` owns the pairings. */
export function isFrontPairings(store: PairingStore): store is FrontPairings {
    return 'phones' in store;
}

/** CoC's pairing with the store in `coc-server`; this server makes a Dev Tunnel token only for a QR code of its own. */
export const FRONT_PAIRING_ADAPTERS: DevTunnelPairingAdapters = {
    coc: { ...COC_PAIRING_ADAPTER, create: options => createFrontPairings(options) },
};
