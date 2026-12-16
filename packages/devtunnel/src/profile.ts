import type { PairingOptions, Pairings } from '@plusplusoneplusplus/coc-native';

export interface TunnelAccess {
    url: string;
    token: string;
    expiresAt: Date;
}

export interface DevTunnelPairingContext {
    dataDir: string;
    getPort: () => number;
    phonePort?: { ensure(): Promise<number> };
    env: NodeJS.ProcessEnv;
}

/** Each profile owns pairing discovery; a preference filename does not configure the SDK. */
export interface DevTunnelPairingAdapter {
    create(options: PairingOptions): Pairings;
    mintAccess(context: DevTunnelPairingContext): Promise<TunnelAccess>;
}

export interface DevTunnelProfile {
    id: string;
    preferenceFileName: string;
    defaultTunnelSuffix: string;
    cliFallbackDirectory: readonly string[];
    environment: {
        tunnelId: string;
        tunnelUrl: string;
        cliTimeout: string;
        urlTimeout: string;
        restartInterval: string;
        livenessInterval: string;
    };
    pairing: DevTunnelPairingAdapter;
}
