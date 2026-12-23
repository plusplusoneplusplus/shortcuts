/**
 * The Rust switches (`COC_STORE_OWNER_*`, `COC_SERVICE_OWNER_*`,
 * `COC_SERVE_RUST_FRONT`, `COC_DESKTOP_RUST_FRONT`) belong to this server
 * only. {@link takeOwnerSwitches} removes them from the environment once the
 * server has read them, as `takeFrontConfig` does with the front's secret, so
 * agents, terminals, sandboxes and the test servers they start never see
 * them: a chat working on CoC itself must not run its tests with Rust parts
 * on, or have them refuse to start.
 *
 * Nothing in this process loses them: store owners are read once per process
 * (`rust/base/src/store_owner.rs`) and read here before they go; service
 * owners and the front switches are only read by coc-server and `coc serve`'s
 * launcher, which keep their own environment, so a restart by the serve loop,
 * the desktop app or coc-server starts with the same switches.
 */
import { storeOwners } from '@plusplusoneplusplus/coc-native';

const SWITCH = /^COC_(STORE|SERVICE)_OWNER_|^COC_(SERVE|DESKTOP)_RUST_FRONT$/i;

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
): string[] {
    const names = Object.keys(env).filter(isRustSwitch);
    // Store owners are cached on first read; read them while they are still set.
    if (names.some(name => /^COC_STORE_OWNER_/i.test(name))) {readStoreOwners();}
    for (const name of names) {delete env[name];}
    return names;
}
