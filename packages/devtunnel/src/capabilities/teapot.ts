import { PairingError, Pairings } from '@plusplusoneplusplus/coc-native';
import { createDevTunnelCliRunner, resolveDevTunnelCliPath } from '../cli';
import { readDevTunnelConfig } from '../config';
import { deriveDevTunnelPublicUrl, parseDevTunnelPublicUrl, readDevTunnelPublicUrl } from '../host';
import type { DevTunnelPairingAdapter, DevTunnelPairingContext } from '../profile';

function notReady(): never {
    throw new PairingError('FailedPrecondition', 'The selected tunnel is not ready for pairing');
}

function unavailable(): never {
    throw new PairingError('Unavailable', 'Unable to issue tunnel access');
}

function activePort(context: DevTunnelPairingContext): number {
    try { return context.getPort(); } catch { return notReady(); }
}

/** A coherent selected-profile pair always wins over environment discovery. */
function selection(context: DevTunnelPairingContext): { tunnelId: string; url: string } {
    try {
        const { profile, env } = context;
        const config = readDevTunnelConfig(context.dataDir, { fileName: profile.preferenceFileName });
        const tunnelId = config.publicUrl ? config.tunnelId : env[profile.environment.tunnelId];
        const url = config.publicUrl ?? env[profile.environment.tunnelUrl];
        if (!tunnelId || tunnelId.length > 128 || !/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)?$/i.test(tunnelId) || !url) {
            return notReady();
        }
        return { tunnelId, url };
    } catch {
        return notReady();
    }
}

/** Native parsing supplies the service code/port; reject anything but a bare HTTPS root. */
function publicUrl(raw: string, port: number): string {
    try {
        const url = new URL(raw);
        const parts = parseDevTunnelPublicUrl(raw);
        const canonical = deriveDevTunnelPublicUrl({ knownUrl: raw, port });
        if (!Number.isInteger(port) || port < 1 || port > 65535 || !parts || parts.port !== port || !canonical
            || url.protocol !== 'https:' || !url.hostname.endsWith('.devtunnels.ms') || url.username || url.password
            || (raw !== url.origin && raw !== `${url.origin}/`)
            || (url.port && url.hostname !== `${parts.code}.${parts.cluster}.devtunnels.ms`)) {
            return notReady();
        }
        return canonical;
    } catch {
        return notReady();
    }
}

function assertHosted(context: DevTunnelPairingContext, tunnelId: string, url: string, port: number): void {
    try {
        const hosted = context.getHostedTunnel?.();
        if (!hosted || hosted.tunnelId !== tunnelId || hosted.port !== port || publicUrl(hosted.url, port) !== url) {
            return notReady();
        }
    } catch { return notReady(); }
}

function accessToken(stdout: string): { token: string; expiresAt: Date } {
    try {
        const body = JSON.parse(stdout);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { return unavailable(); }
        const candidates = [body.accessTokens?.connect, body.token, body.accessToken].filter(value => value !== undefined);
        const token = candidates[0];
        if (candidates.length !== 1 || typeof token !== 'string' || token.length > 16384
            || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) { return unavailable(); }
        // This is expiry metadata from the trusted local CLI, not signature verification.
        const { exp } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        const expiresAt = new Date(typeof exp === 'number' ? exp * 1000 : NaN);
        if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) { return unavailable(); }
        return { token, expiresAt };
    } catch {
        return unavailable();
    }
}

/** Tunnel-wide connect tokens require an operator-owned, dedicated Teapot tunnel. */
export const TEAPOT_PAIRING_ADAPTER: DevTunnelPairingAdapter = {
    create(options) {
        return new Pairings(options);
    },
    async mintAccess(context) {
        if (context.phonePort) {
            throw new PairingError('FailedPrecondition', 'Teapot pairing requires the whole HTTP server port');
        }
        const selected = selection(context);
        const port = activePort(context);
        const url = publicUrl(selected.url, port);
        let cliPath: string | undefined;
        let runner = context.runner;
        try {
            cliPath = context.resolveCliPath ? context.resolveCliPath() : resolveDevTunnelCliPath({
                env: context.env, fallbackDirectory: context.profile.cliFallbackDirectory,
            });
            runner ??= createDevTunnelCliRunner({
                ...context.env, COC_DEVTUNNEL_CLI_TIMEOUT_SEC: context.env[context.profile.environment.cliTimeout],
            });
        } catch { return unavailable(); }
        if (!cliPath) { return unavailable(); }
        // Prefer the caller's live host: some CLI versions omit URLs from port list.
        if (context.getHostedTunnel) {
            assertHosted(context, selected.tunnelId, url, port);
        } else {
            let currentUrl: string | undefined;
            try {
                currentUrl = await readDevTunnelPublicUrl({ tunnelId: selected.tunnelId, port, cliPath, runner });
            } catch { return unavailable(); }
            if (!currentUrl || publicUrl(currentUrl, port) !== url) { return notReady(); }
        }
        let output;
        try {
            output = await runner(cliPath, ['token', selected.tunnelId, '--scopes', 'connect', '--json']);
        } catch { return unavailable(); }
        if (output.exitCode !== 0 || output.spawnError) { return unavailable(); }
        const access = accessToken(output.stdout);
        // Do not publish a token when configuration changed while the CLI was running.
        const latest = selection(context);
        const latestPort = activePort(context);
        if (latest.tunnelId !== selected.tunnelId || latestPort !== port || publicUrl(latest.url, latestPort) !== url) {
            return notReady();
        }
        if (context.getHostedTunnel) { assertHosted(context, selected.tunnelId, url, port); }
        return { url, ...access };
    },
};
