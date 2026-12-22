import { describe, it, expect } from 'vitest';
/**
 * `devtunnel port list` / `devtunnel connect` output parsing inside the Rust
 * DevTunnel connector core, through the TypeScript wrapper.
 */
import { createDevTunnelConnectorCore } from '../src/remote-connectors';

class DevTunnelPortParseError extends Error {}

const MESSAGES: Record<string, string> = {
    'zero-http-ports': 'No HTTP ports are configured for this DevTunnel',
    'multiple-http-ports': 'Multiple HTTP ports are configured for this DevTunnel',
    'unparsable-output': 'Unable to parse devtunnel port list output',
};

function parseDevTunnelHttpPortInfo(output: string): { port: number; publicUrl?: string } {
    const core = createDevTunnelConnectorCore();
    const { generation } = core.connect('t', false);
    const list = core.portList('t', generation, output, '');
    if (list.error) throw new DevTunnelPortParseError(list.error);
    return { port: list.port!, publicUrl: list.publicUrl ?? undefined };
}

function parseDevTunnelHttpPort(output: string): number {
    return parseDevTunnelHttpPortInfo(output).port;
}

/** Feed `output` to a spawned child the way `devtunnel connect` prints it. */
function parseDevTunnelForwardedPort(output: string, hostPort: number): number | undefined {
    const core = createDevTunnelConnectorCore();
    const { generation } = core.connect('t', false);
    const { child } = core.portList('t', generation, `${hostPort} http coc`, '');
    core.childOutput('t', child!, output, hostPort);
    return core.forward('t', child!).port ?? undefined;
}

function expectParseError(output: string, code: string): void {
    expect(() => parseDevTunnelHttpPort(output)).toThrow(DevTunnelPortParseError);
    expect(() => parseDevTunnelHttpPort(output)).toThrow(MESSAGES[code]);
}

describe('parseDevTunnelHttpPort', () => {
    it('returns the single HTTP port from table output', () => {
        const output = `
Port  Protocol  Description
----  --------  -----------
4000  http      coc
9229  tcp       debugger
`;
        expect(parseDevTunnelHttpPort(output)).toBe(4000);
    });

    it('returns the single HTTP port from JSON output', () => {
        expect(parseDevTunnelHttpPort(JSON.stringify({
            ports: [
                { portNumber: 4000, protocol: 'http' },
                { portNumber: 22, protocol: 'tcp' },
            ],
        }))).toBe(4000);
    });

    it('reports zero HTTP ports explicitly', () => {
        expectParseError('22 tcp ssh', 'zero-http-ports');
    });

    it('reports multiple HTTP ports explicitly', () => {
        expectParseError('4000 http coc\n5000 http other', 'multiple-http-ports');
    });

    it('reports malformed output explicitly', () => {
        expectParseError('not a table', 'unparsable-output');
    });
});

describe('parseDevTunnelHttpPortInfo', () => {
    it('returns port and publicUrl from JSON output with portUri', () => {
        const result = parseDevTunnelHttpPortInfo(JSON.stringify({
            ports: [
                { portNumber: 4000, protocol: 'http', portUri: 'https://abc123-4000.usw2.devtunnels.ms' },
                { portNumber: 22, protocol: 'tcp' },
            ],
        }));
        expect(result).toEqual({ port: 4000, publicUrl: 'https://abc123-4000.usw2.devtunnels.ms' });
    });

    it('returns port and publicUrl from JSON output with uri field', () => {
        const result = parseDevTunnelHttpPortInfo(JSON.stringify({
            ports: [
                { portNumber: 4000, protocol: 'http', uri: 'https://my-tunnel-4000.usw2.devtunnels.ms' },
            ],
        }));
        expect(result).toEqual({ port: 4000, publicUrl: 'https://my-tunnel-4000.usw2.devtunnels.ms' });
    });

    it('returns port without publicUrl when JSON output lacks portUri', () => {
        const result = parseDevTunnelHttpPortInfo(JSON.stringify({
            ports: [
                { portNumber: 4000, protocol: 'http' },
            ],
        }));
        expect(result).toEqual({ port: 4000, publicUrl: undefined });
    });

    it('extracts publicUrl from tabular output with Port URI column', () => {
        const output = `Port  Protocol  Port URI
----  --------  --------
4000  http      https://my-tunnel-4000.usw2.devtunnels.ms
9229  tcp       https://my-tunnel-9229.usw2.devtunnels.ms
`;
        const result = parseDevTunnelHttpPortInfo(output);
        expect(result).toEqual({ port: 4000, publicUrl: 'https://my-tunnel-4000.usw2.devtunnels.ms' });
    });

    it('returns undefined publicUrl from tabular output without Port URI column', () => {
        const output = `Port  Protocol  Description
----  --------  -----------
4000  http      coc
`;
        const result = parseDevTunnelHttpPortInfo(output);
        expect(result).toEqual({ port: 4000, publicUrl: undefined });
    });

    it('prefers portUri over uri in JSON', () => {
        const result = parseDevTunnelHttpPortInfo(JSON.stringify({
            ports: [
                { portNumber: 4000, protocol: 'http', portUri: 'https://preferred.devtunnels.ms', uri: 'https://other.devtunnels.ms' },
            ],
        }));
        expect(result.publicUrl).toBe('https://preferred.devtunnels.ms');
    });

    it('handles JSON array format', () => {
        const result = parseDevTunnelHttpPortInfo(JSON.stringify([
            { port: 4000, protocol: 'http', portUri: 'https://arr-4000.devtunnels.ms' },
        ]));
        expect(result).toEqual({ port: 4000, publicUrl: 'https://arr-4000.devtunnels.ms' });
    });

    it('throws on empty output', () => {
        expect(() => parseDevTunnelHttpPortInfo('')).toThrow(DevTunnelPortParseError);
    });

    it('throws on zero HTTP ports', () => {
        expect(() => parseDevTunnelHttpPortInfo('22 tcp ssh')).toThrow(DevTunnelPortParseError);
    });

    it('throws on multiple HTTP ports', () => {
        expect(() => parseDevTunnelHttpPortInfo('4000 http coc\n5000 http other')).toThrow(DevTunnelPortParseError);
    });
});

describe('parseDevTunnelForwardedPort', () => {
    it('parses the local port from a "Forwarding from <addr>:<local> to host port <host>" line', () => {
        const output = 'SSH: Forwarding from 127.0.0.1:63770 to host port 46279.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(63770);
    });

    it('parses the local port from an IPv6 forwarding line', () => {
        const output = 'SSH: Forwarding from [::1]:63770 to host port 46279.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(63770);
    });

    it('parses the local port from a "Forwarding port <host> to local port <local>" line', () => {
        const output = 'Forwarding port 46279 to local port 50001.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(50001);
    });

    it('handles same-port forwarding (local === host)', () => {
        const output = 'Forwarding from 127.0.0.1:46279 to host port 46279.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(46279);
    });

    it('picks the line matching the requested host port among several', () => {
        const output = [
            'Forwarding from 127.0.0.1:11111 to host port 22.',
            'Forwarding from 127.0.0.1:63770 to host port 46279.',
        ].join('\n');
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(63770);
    });

    it('parses real multi-line devtunnel connect output', () => {
        const output = [
            'Connected to tunnel: db-west3-wsl',
            'SSH: Forwarding from 127.0.0.1:63770 to host port 46279.',
            'SSH: Forwarding from [::1]:63770 to host port 46279.',
            'SSH: PortForwardingService listening on 127.0.0.1:63770.',
        ].join('\n');
        expect(parseDevTunnelForwardedPort(output, 46279)).toBe(63770);
    });

    it('returns undefined when no forwarding line matches the host port', () => {
        const output = 'Forwarding from 127.0.0.1:63770 to host port 22.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBeUndefined();
    });

    it('returns undefined for empty output', () => {
        expect(parseDevTunnelForwardedPort('', 46279)).toBeUndefined();
    });

    it('rejects out-of-range local ports', () => {
        const output = 'Forwarding from 127.0.0.1:99999 to host port 46279.';
        expect(parseDevTunnelForwardedPort(output, 46279)).toBeUndefined();
    });
});
