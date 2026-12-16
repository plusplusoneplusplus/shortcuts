import { mintPhoneTunnelAccess, mintTunnelAccess, Pairings } from '@plusplusoneplusplus/coc-native';
import type { DevTunnelProfile } from '../profile';

/**
 * Until a live check shows the relay enforces port tokens everywhere CoC runs, a
 * phone port whose port token can't be minted gets a tunnel-wide token (logged).
 * Set to false to refuse Dev Tunnel pairing instead.
 */
const ALLOW_TUNNEL_WIDE_FALLBACK = true;

export const COC_DEVTUNNEL_PROFILE: DevTunnelProfile = {
    id: 'coc',
    preferenceFileName: 'desktop-devtunnel.json',
    defaultTunnelSuffix: 'coc',
    cliFallbackDirectory: ['.coc', 'bin'],
    environment: {
        tunnelId: 'COC_DEVTUNNEL_ID',
        tunnelUrl: 'COC_DEVTUNNEL_URL',
        cliTimeout: 'COC_DEVTUNNEL_CLI_TIMEOUT_SEC',
        urlTimeout: 'COC_DEVTUNNEL_URL_TIMEOUT',
        restartInterval: 'COC_DEVTUNNEL_RESTART_INTERVAL_HOURS',
        livenessInterval: 'COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC',
    },
    pairing: {
        create(options) {
            return new Pairings(options);
        },
        async mintAccess({ dataDir, getPort, phonePort, env }) {
            // Omit env for the native default: it also reads environment changes made
            // outside Node. An explicit runtime environment is isolated from it.
            const extra = env === process.env ? {} : {
                env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
            };
            if (phonePort) {
                const access = await mintPhoneTunnelAccess({
                    dataDir, port: getPort(), phonePort: await phonePort.ensure(), allowTunnelFallback: ALLOW_TUNNEL_WIDE_FALLBACK,
                    ...extra,
                });
                if (access.scope === 'tunnel') {
                    process.stderr.write(`[devices] phone port token unavailable (${access.fallbackReason ?? 'unknown'}); handed out a tunnel-wide token\n`);
                }
                return { url: access.url, token: access.token, expiresAt: new Date(access.expiresAtMs) };
            }
            const access = await mintTunnelAccess({ dataDir, port: getPort(), ...extra });
            return { url: access.url, token: access.token, expiresAt: new Date(access.expiresAtMs) };
        },
    },
};
