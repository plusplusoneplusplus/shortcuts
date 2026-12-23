/**
 * Saved environments, run natively (`rust/core/src/saved_environments.rs`):
 * named setups saved on this server and picked by projects (`group.json`
 * `environmentId`) and sandboxes (`environmentId` on the create request).
 *
 * `<dataDir>/environments.json` holds names, per-repo setup and plain
 * variables. Secret values live in `<dataDir>/environments-secrets.json`
 * (mode 0600) and never leave the server: reads return secret names only.
 * Each server keeps its own environments, so secrets never cross machines.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { sandboxRepoKeyOf } from './sandbox-manager';
import { sandboxParseRepoUrl } from './sandbox-repo-url';
import { readAnswer } from './workspace-answer';

/** The slice of the addon this capability needs. */
export interface NativeSavedEnvironmentsAddon {
    savedEnvironmentsList: typeof Bindings.savedEnvironmentsList;
    savedEnvironmentsProcessEnv: typeof Bindings.savedEnvironmentsProcessEnv;
    savedEnvironmentsChange: typeof Bindings.savedEnvironmentsChange;
}

const ADDON_FUNCTIONS: readonly (keyof NativeSavedEnvironmentsAddon)[] = ['savedEnvironmentsList', 'savedEnvironmentsProcessEnv', 'savedEnvironmentsChange'];

let cached: NativeSavedEnvironmentsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeSavedEnvironments(): NativeSavedEnvironmentsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeSavedEnvironmentsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the saved environments capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** How a fresh checkout of one repo is prepared. */
export interface EnvironmentRepoSetup {
    command?: string;
    /** Ignored files to copy from the project's own folder (local sandboxes only). */
    copy?: string[];
}

export interface EnvironmentRecord {
    id: string;
    name: string;
    /** Keyed by normalized repo URL (`host/owner/repo`, see {@link environmentRepoKey}). */
    repos: Record<string, EnvironmentRepoSetup>;
    /** Plain variables, set for setup commands and for the agent and its commands. */
    variables: Record<string, string>;
    /** Names of the secrets; values are write-only. */
    secretNames: string[];
    createdAt: string;
    updatedAt: string;
}

/** A partial update. `null` removes a repo, variable or secret. */
export interface EnvironmentUpdate {
    name?: string;
    repos?: Record<string, EnvironmentRepoSetup | null>;
    variables?: Record<string, string | null>;
    secrets?: Record<string, string | null>;
}

/** A refused change. */
export class EnvironmentError extends Error {
    constructor(public readonly status: 400 | 404, message: string) {
        super(message);
    }
}

/** The sandbox manager's key for a repo URL (host/owner/repo); the trimmed input when it doesn't parse. */
export function environmentRepoKey(url: string): string {
    const parsed = sandboxParseRepoUrl(url);
    return parsed.ok ? sandboxRepoKeyOf(parsed.value) : url.trim();
}

function read<T>(json: string): T {
    return readAnswer<T>(json, ({ kind, message, status }) => kind === 'environment' ? new EnvironmentError(status === 404 ? 404 : 400, message) : undefined);
}

export class EnvironmentStore {
    constructor(private readonly dataDir: string) {}

    /** Every environment, by name. */
    async list(): Promise<EnvironmentRecord[]> {
        return read(await loadNativeSavedEnvironments().savedEnvironmentsList(this.dataDir));
    }

    async get(id: string): Promise<EnvironmentRecord | undefined> {
        return (await this.list()).find(record => record.id === id);
    }

    create(input: EnvironmentUpdate & { name: string }): Promise<EnvironmentRecord> {
        return this.change('create', '', input);
    }

    update(id: string, update: EnvironmentUpdate): Promise<EnvironmentRecord> {
        return this.change('update', id, update);
    }

    /** Whether there was such an environment. */
    remove(id: string): Promise<boolean> {
        return this.change('remove', id, {});
    }

    /**
     * Variables and secret values to set for processes in this environment.
     * Secrets win over plain variables of the same name. Undefined when the
     * environment does not exist.
     */
    async processEnv(id: string): Promise<Record<string, string> | undefined> {
        return read(await loadNativeSavedEnvironments().savedEnvironmentsProcessEnv(this.dataDir, id));
    }

    private async change<T>(op: string, id: string, update: EnvironmentUpdate): Promise<T> {
        return read(await loadNativeSavedEnvironments().savedEnvironmentsChange(this.dataDir, op, id, JSON.stringify(update)));
    }
}
