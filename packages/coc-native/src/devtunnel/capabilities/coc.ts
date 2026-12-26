import type { DevTunnelPairingAdapter } from '../profile';
import { COC_DEVTUNNEL_PROFILE } from '../profiles/coc';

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
};
