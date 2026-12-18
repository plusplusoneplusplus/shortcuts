import { mintPhoneTunnelAccess, mintTunnelAccess, Pairings } from '@plusplusoneplusplus/coc-native';
import type { DevTunnelPairingAdapter } from '../profile';
import { COC_DEVTUNNEL_PROFILE } from '../profiles/coc';

/**
 * Until a live check shows the relay enforces port tokens everywhere CoC runs, a
 * phone port whose port token can't be minted gets a tunnel-wide token (logged).
 * Set to false to refuse Dev Tunnel pairing instead.
 */
const ALLOW_TUNNEL_WIDE_FALLBACK = true;

export const COC_PAIRING_ADAPTER: DevTunnelPairingAdapter = {
    validate(profile) {
        // The native CoC discovery contract owns these locations/names. Do not
        // accept a JSON setting that would host one tunnel but mint for another.
        const defaults = COC_DEVTUNNEL_PROFILE;
        if (profile.preferenceFileName !== defaults.preferenceFileName
            || profile.environment.tunnelId !== defaults.environment.tunnelId
            || profile.environment.tunnelUrl !== defaults.environment.tunnelUrl
            || JSON.stringify(profile.cliFallbackDirectory) !== JSON.stringify(defaults.cliFallbackDirectory)) {
            throw new Error('CoC pairing requires its built-in tunnel discovery settings; select another registered capability for custom discovery.');
        }
    },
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
};
