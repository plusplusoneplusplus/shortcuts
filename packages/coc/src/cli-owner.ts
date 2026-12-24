/**
 * Who answers the `coc` command line: this package, or coc-server with
 * `COC_CLI_OWNER=server`. A module of its own, so the entry point can ask
 * before anything is loaded.
 */

export const CLI_OWNER_ENV = 'COC_CLI_OWNER';

export function rustCliIsOn(env: NodeJS.ProcessEnv): boolean {
    return env[CLI_OWNER_ENV]?.trim().toLowerCase() === 'server';
}

let atStart: boolean | undefined;

/** {@link rustCliIsOn} for the environment this process started with, which `takeOwnerSwitches` cleans. */
export function startedWithRustCli(): boolean {
    return atStart ??= rustCliIsOn(process.env);
}
