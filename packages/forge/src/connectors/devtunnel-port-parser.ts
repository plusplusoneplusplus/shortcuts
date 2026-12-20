import { forgeConnectorsParseForwardedPort, forgeConnectorsParseHttpPortInfo } from '@plusplusoneplusplus/coc-native';

export type DevTunnelPortParseErrorCode =
    | 'zero-http-ports'
    | 'multiple-http-ports'
    | 'unparsable-output';

export class DevTunnelPortParseError extends Error {
    constructor(public readonly code: DevTunnelPortParseErrorCode, message: string) {
        super(message);
        this.name = 'DevTunnelPortParseError';
    }
}

export interface ParsedHttpPort {
    port: number;
    publicUrl?: string;
}

export function parseDevTunnelHttpPortInfo(output: string): ParsedHttpPort {
    const info = forgeConnectorsParseHttpPortInfo(output);
    if ('error' in info) {
        throw new DevTunnelPortParseError(info.error, info.message);
    }
    return info;
}

/** Compat wrapper — returns only the port number. */
export function parseDevTunnelHttpPort(output: string): number {
    return parseDevTunnelHttpPortInfo(output).port;
}

/**
 * Parse the local forwarded port from `devtunnel connect` output for a given remote host port.
 *
 * `devtunnel connect` forwards the remote (host) port to a possibly-different local port and logs
 * lines such as:
 *   "Forwarding from 127.0.0.1:63770 to host port 46279."
 *   "Forwarding from [::1]:63770 to host port 46279."
 *   "Forwarding port 46279 to local port 63770."
 * Returns the local port mapped to `hostPort`, or undefined if no mapping is present.
 */
export function parseDevTunnelForwardedPort(output: string, hostPort: number): number | undefined {
    return forgeConnectorsParseForwardedPort(output, hostPort);
}
