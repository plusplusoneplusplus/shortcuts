import * as os from 'os';

/** This machine's Tailscale address (100.64.0.0/10), only where a test may listen on it: COC_CONFORMANCE_TAILNET=1. */
export const tailnetAddress = process.env.COC_CONFORMANCE_TAILNET !== '1' ? undefined : Object.values(os.networkInterfaces()).flat()
    .find(info => {
        const [a, b] = info!.address.split('.').map(Number);
        return info!.family === 'IPv4' && !info!.internal && a === 100 && b >= 64 && b <= 127;
    })?.address;
