/**
 * Test double for the WSL leg of coc-native's `execGitAsync`.
 *
 * WSL routing now happens inside the native addon, which spawns `wsl.exe`
 * itself; the argv it builds is covered by the Rust recording-spawner tests.
 * Forge's diff tests still need to drive WSL-shaped repositories end to end
 * on any host, so this double reproduces the transport contract — the
 * `wsl.exe -d <distro> --cd <root> --exec git -C <root> <args>` shape, `env` handed
 * over through `WSLENV`, trimmed
 * stdout, `git <args> failed: <stderr>` rejections and caller-signal reasons —
 * on top of the (mocked) `execFileAsync`, and leaves host roots to the real
 * implementation.
 */
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import type * as CocNative from '@plusplusoneplusplus/coc-native';

type ExecGitAsync = typeof CocNative.execGitAsync;

export function withWslGitTransport(actual: typeof CocNative): ExecGitAsync {
    return async (args, repoRoot, options) => {
        const context = actual.resolveWorkspaceExecutionContext(repoRoot);
        if (context.kind !== 'wsl') return actual.execGitAsync(args, repoRoot, options);
        const root = actual.translatePathForExecution(repoRoot, context);
        const env = options?.env;
        try {
            const { stdout } = await execFileAsync(
                actual.getWslExecutablePath(),
                actual.buildWslCommandArgs(context, ['git', '-C', root, ...args]),
                {
                    ...(env ? { env: { ...process.env, ...env, WSLENV: Object.keys(env).join(':') } } : {}),
                    timeout: options?.timeout ?? 30_000, maxBuffer: options?.maxBuffer, cwd: options?.cwd, windowsHide: true, signal: options?.signal,
                },
            );
            return String(stdout).replace(/\r?\n$/, '');
        } catch (err: unknown) {
            if (options?.signal?.aborted) throw options.signal.reason;
            const stderr = (err as { stderr?: unknown } | null)?.stderr;
            const detail = typeof stderr === 'string' && stderr ? stderr : err instanceof Error ? err.message : String(err);
            throw new Error(`git ${args.join(' ')} failed: ${detail}`);
        }
    };
}
