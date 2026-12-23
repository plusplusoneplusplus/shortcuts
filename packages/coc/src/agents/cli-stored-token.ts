import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadNativeCopilotTrust } from '@plusplusoneplusplus/coc-native';
import { getSDKLogger } from './logger';

const AMBIENT_TOKEN_VARS = ['COPILOT_SDK_AUTH_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

interface CliAuthProbe {
    start(): Promise<void>;
    stop(): Promise<Error[] | void>;
    rpc: { account: { getCurrentAuth(): Promise<{ authInfo?: { type: string } | null }> } };
}

class CliCredentialConfigError extends Error {
    constructor() {
        super('Copilot CLI credential config could not be read or contains invalid credentials.');
    }
}

class CliAuthProbeStopError extends Error {
    constructor() {
        super('Copilot authentication probe could not be stopped.');
    }
}

class CliAuthProbeTimeoutError extends Error {}

interface SafeProbeErrorFields {
    type: string;
    code?: string;
    reason?: string;
    exitCode?: number;
}

function safeProbeError(error: unknown): SafeProbeErrorFields & { cause?: SafeProbeErrorFields } {
    const fields = (value: unknown): SafeProbeErrorFields => {
        const type = value instanceof CliAuthProbeTimeoutError ? 'timeout'
            : value instanceof TypeError ? 'TypeError'
                : value instanceof Error ? 'Error' : typeof value;
        const code = value !== null && typeof value === 'object' && 'code' in value ? value.code : undefined;
        const message = value instanceof Error ? value.message : '';
        const exit = /^CLI server exited with code (\d{1,3})(?:\n|$)/.exec(message);
        const reason = exit ? 'runtime-exited'
            : message.startsWith('CLI server exited with signal ') ? 'runtime-signaled'
                : message.startsWith('Failed to start CLI server:') ? 'runtime-start-failed'
                    : message.startsWith('Copilot CLI runtime not found:') ? 'runtime-not-found'
                        : message.startsWith('Copilot CLI speaks protocol ') ? 'protocol-mismatch'
                            : message.startsWith('Copilot CLI connection closed') || message.startsWith('Copilot CLI is not running (') ? 'connection-closed'
                                : undefined;
        return {
            type,
            ...(typeof code === 'string' && Object.prototype.hasOwnProperty.call(os.constants.errno, code) ? { code } : {}),
            ...(reason ? { reason } : {}),
            ...(exit && Number(exit[1]) <= 255 ? { exitCode: Number(exit[1]) } : {}),
        };
    };
    try {
        const cause = error !== null && typeof error === 'object' && 'cause' in error ? error.cause : undefined;
        return { ...fields(error), ...(cause === undefined ? {} : { cause: fields(cause) }) };
    } catch {
        return { type: 'unknown' };
    }
}

function cliConfigPath(env: NodeJS.ProcessEnv, home: string): string {
    return path.join(env.COPILOT_HOME ? path.resolve(home, env.COPILOT_HOME) : path.join(home, '.copilot'), 'config.json');
}

/**
 * Token the Copilot CLI stored for its selected account.
 *
 * Missing credentials leave runtime resolution untouched; malformed config or
 * credentials fail without silently switching accounts.
 */
export function readCliStoredToken(
    env: NodeJS.ProcessEnv = process.env,
    home: string = os.homedir(),
): string | undefined {
    if (AMBIENT_TOKEN_VARS.some(name => env[name])) return undefined;
    const { copilotStoredToken } = loadNativeCopilotTrust();
    try {
        return copilotStoredToken(cliConfigPath(env, home)) ?? undefined;
    } catch {
        throw new CliCredentialConfigError();
    }
}

/**
 * Probe runtime authentication without creating a session. Keyring and explicit
 * runtime credentials win; a CLI file token takes precedence over gh fallback.
 */
export async function resolveCliStoredToken(
    createClient: () => CliAuthProbe | Promise<CliAuthProbe>,
    env: NodeJS.ProcessEnv = process.env,
    home: string = os.homedir(),
): Promise<string | undefined> {
    if (env.COPILOT_SDK_DEFAULT_CONNECTION?.toLowerCase() === 'inprocess'
        || AMBIENT_TOKEN_VARS.some(name => env[name])) return undefined;
    if (!fs.existsSync(cliConfigPath(env, home))) return undefined;

    for (let attempt = 1; attempt <= 2; attempt++) {
        let client: CliAuthProbe | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let expired = false;
        let phase: 'create' | 'start' | 'getCurrentAuth' = 'create';
        let authInfo: { type: string } | null | undefined;
        try {
            client = await createClient();
            const probe = client;
            authInfo = await Promise.race([
                (async () => {
                    phase = 'start';
                    await probe.start();
                    if (expired) throw new CliAuthProbeTimeoutError();
                    phase = 'getCurrentAuth';
                    const result = await probe.rpc.account.getCurrentAuth();
                    if (expired) throw new CliAuthProbeTimeoutError();
                    return result.authInfo;
                })(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        expired = true;
                        reject(new CliAuthProbeTimeoutError());
                    }, 10_000);
                }),
            ]);
        } catch (error) {
            if (error instanceof CliCredentialConfigError) throw error;
            getSDKLogger().warn({ attempt, phase, error: safeProbeError(error) }, 'Copilot authentication probe failed (error details redacted).');
            if (attempt === 2) {
                if (!client) throw error;
                throw new Error('Copilot runtime authentication discovery failed.');
            }
            continue;
        } finally {
            clearTimeout(timer);
            if (client) {
                try { await client.stop(); }
                catch (error) {
                    getSDKLogger().warn({ attempt, phase: 'stop', error: safeProbeError(error) }, 'Copilot authentication probe failed (error details redacted).');
                    throw new CliAuthProbeStopError();
                }
            }
        }

        if (authInfo && authInfo.type !== 'gh-cli') return undefined;
        const token = readCliStoredToken(env, home);
        if (token) getSDKLogger().info('Copilot keyring credentials unavailable; using selected CLI account config credential.');
        return token;
    }
    throw new Error('Copilot runtime authentication discovery failed.');
}
