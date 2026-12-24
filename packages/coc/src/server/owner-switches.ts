/**
 * The Rust switches (`COC_STORE_OWNER_*`, `COC_SERVICE_OWNER_*`,
 * `COC_TURN_OWNER_*`, `COC_CLI_OWNER`, `COC_SERVE_RUST_FRONT`,
 * `COC_DESKTOP_RUST_FRONT`, `COC_SERVER_WITHOUT_NODE`) belong to this server
 * only. {@link takeOwnerSwitches} removes them from the environment once the
 * server has read them, as `takeFrontConfig` does with the front's secret, so
 * agents, terminals, sandboxes and the test servers they start never see
 * them: a chat working on CoC itself must not run its tests with Rust parts
 * on, or have them refuse to start.
 *
 * Nothing in this process loses them: store and turn owners are read once
 * per process (`rust/base/src/store_owner.rs`, `turn_owner.rs`), the command line's
 * by `cli-owner.ts`, all read here before they go; service
 * owners and the front switches are only read by coc-server and `coc serve`'s
 * launcher, which keep their own environment, so a restart by the serve loop,
 * the desktop app or coc-server starts with the same switches.
 */
import { storeOwners, turnOwners } from '@plusplusoneplusplus/coc-native';
import { startedWithRustCli } from '../cli-owner';

const SWITCH = /^COC_(STORE|SERVICE|TURN)_OWNER_|^COC_CLI_OWNER$|^COC_(SERVE|DESKTOP)_RUST_FRONT$|^COC_SERVER_WITHOUT_NODE$/i;

/** Whether `name` is one of the Rust switches. */
export function isRustSwitch(name: string): boolean {
    return SWITCH.test(name);
}

/**
 * Remove every Rust switch from `env`, after fixing this process's store
 * owners from them. Answers the names removed.
 */
export function takeOwnerSwitches(
    env: NodeJS.ProcessEnv = process.env,
    readStoreOwners: () => unknown = () => storeOwners(),
    readTurnOwners: () => unknown = () => turnOwners(),
    readCliOwner: () => unknown = () => startedWithRustCli(),
): string[] {
    const names = Object.keys(env).filter(isRustSwitch);
    // Store, turn and command line owners are cached on first read; read them while they are still set.
    if (names.some(name => /^COC_STORE_OWNER_/i.test(name))) {readStoreOwners();}
    if (names.some(name => /^COC_TURN_OWNER_/i.test(name))) {readTurnOwners();}
    if (names.some(name => /^COC_CLI_OWNER$/i.test(name))) {readCliOwner();}
    for (const name of names) {delete env[name];}
    return names;
}
