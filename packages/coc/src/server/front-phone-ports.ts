/**
 * The ways in for phones when `coc-server` owns them
 * (`COC_STORE_OWNER_PHONE_PORTS=server`): it opens the ports and checks every
 * phone's request (`rust/server/src/phone_ports.rs` in coc-native, the rules of
 * phone-gate.ts and tailnet-listener.ts). Node still answers the pairing calls,
 * which open and close the ports through this.
 */
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { DeviceServiceDeps } from './rpc/device-service';

export interface FrontPhonePortsOptions {
    dataDir: string;
    /** The public address: coc-server's own. */
    host: string;
    port: number;
    /** Whether Dev Tunnel phones have a port of their own. */
    tunnelPort: boolean;
}

/**
 * Turns the gate on. Until then coc-server refuses every phone, so this comes
 * before the server takes requests, and a start without coc-server fails.
 */
export async function openFrontPhonePorts(options: FrontPhonePortsOptions, channel: Pick<InternalChannelClient, 'call'> = internalChannel()): Promise<void> {
    await channel.call('phone_ports', 'open', options);
}

/** The ports as the pairing calls use them. */
export function frontPhonePorts(channel: () => Pick<InternalChannelClient, 'call'> = internalChannel): Required<Pick<DeviceServiceDeps, 'tailnet' | 'pairingPort' | 'tunnelPhonePort'>> {
    return {
        tailnet: { ensureListening: () => channel().call('phone_ports', 'tailnet') },
        pairingPort: {
            ensure: () => channel().call('phone_ports', 'pairing'),
            close: () => channel().call('phone_ports', 'close-pairing'),
        },
        tunnelPhonePort: { ensure: () => channel().call('phone_ports', 'tunnel') },
    };
}
