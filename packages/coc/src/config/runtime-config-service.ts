/**
 * Central service that owns config loading, validation, persistence,
 * resolved snapshots, source metadata, revisioning, and update notifications.
 *
 * Consumers obtain the current config snapshot from this service instead of
 * independently calling resolveConfig(). Admin config writes go through
 * updateConfig() so disk writes, validation, source refresh, revision bumping,
 * and listener notifications happen in one place. While `coc-server` owns the
 * settings, `front-runtime-config.ts` stands in for it.
 */

import type { ConfigSourceKey, ConfigFieldSource, AdminConfigWithSource } from '../config';
import type { CLIConfig, ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import {
    updateConfigFile,
    getConfigFilePath,
    getResolvedConfigWithSource,
    getDefaultValues,
} from '../config';
import { updateConfigFileSettings, type ConfigChangeEffect } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Types
// ============================================================================

/** Snapshot of the current runtime config state. */
export interface RuntimeConfigSnapshot {
    config: ResolvedCLIConfig;
    sources: Record<ConfigSourceKey, ConfigFieldSource>;
    revision: number;
}

/** Result of a successful config update. */
export interface RuntimeConfigUpdateResult extends RuntimeConfigSnapshot {
    effects: ConfigChangeEffect[];
}

/** Listener callback invoked after a successful config update. */
export type ConfigChangeListener = (snapshot: RuntimeConfigSnapshot) => void;

// ============================================================================
// Runtime Config Service
// ============================================================================

export class RuntimeConfigService {
    private _config: ResolvedCLIConfig;
    private _sources: Record<ConfigSourceKey, ConfigFieldSource>;
    private _revision: number;
    private _configPath: string;
    private _listeners: Set<ConfigChangeListener> = new Set();
    private _updateQueue: Promise<void> = Promise.resolve();

    constructor(options?: {
        configPath?: string;
        /** Pre-loaded file config (skips file I/O for initial resolution). */
        fileConfig?: CLIConfig;
        /** The state to start from, when it is kept elsewhere. */
        snapshot?: RuntimeConfigSnapshot;
    }) {
        this._configPath = options?.configPath ?? getConfigFilePath();
        if (options?.snapshot) {
            ({ config: this._config, sources: this._sources, revision: this._revision } = options.snapshot);
            return;
        }
        this._revision = 0;

        const initial = getResolvedConfigWithSource(options?.configPath, options?.fileConfig);
        this._config = initial.resolved;
        this._sources = initial.sources;
    }

    // ── Snapshot ─────────────────────────────────────────────────────────

    /** Current resolved config. */
    get config(): ResolvedCLIConfig {
        return this._config;
    }

    /** Current per-field source metadata. */
    get sources(): Record<ConfigSourceKey, ConfigFieldSource> {
        return this._sources;
    }

    /** Monotonically increasing revision counter (starts at 0, bumps on each successful update). */
    get revision(): number {
        return this._revision;
    }

    /** Config file path used by this service. */
    get configPath(): string {
        return this._configPath;
    }

    /** Default values for all tracked config keys (static, computed once). */
    get defaults(): Record<string, unknown> {
        return getDefaultValues();
    }

    /** Return a snapshot object (config + sources + revision). */
    getSnapshot(): RuntimeConfigSnapshot {
        return {
            config: this._config,
            sources: { ...this._sources },
            revision: this._revision,
        };
    }

    // ── Refresh ──────────────────────────────────────────────────────────

    /**
     * Re-read config from disk and refresh the in-memory snapshot.
     * Does NOT increment the revision (no user-initiated change).
     */
    refresh(): void {
        const fresh = getResolvedConfigWithSource(this._configPath);
        this._config = fresh.resolved;
        this._sources = fresh.sources;
    }

    // ── Runtime address overlay ──────────────────────────────────────────

    /**
     * Record the actual bound listening address after the server socket opens.
     *
     * Overlays serve.host/serve.port on the in-memory snapshot so the admin
     * config reflects reality (e.g. desktop's ephemeral port) instead of the
     * config-file / default value. Does not persist to disk and does not bump
     * the revision — this is infrastructure truth, not a user edit.
     */
    async setRuntimeAddress(host: string, port: number): Promise<void> {
        if (this._config.serve) {
            this._config = {
                ...this._config,
                serve: { ...this._config.serve, host, port },
            };
        }
        // Mark source so the UI can show it came from runtime, not the file.
        this._sources = {
            ...this._sources,
            'serve.host': 'runtime',
            'serve.port': 'runtime',
        };
    }

    // ── Update ───────────────────────────────────────────────────────────

    /**
     * Validate and apply a config patch.
     *
     * Serialized through a promise queue so concurrent admin writes
     * cannot corrupt the config file.
     *
     * @param patch - Flat key/value pairs matching ADMIN_SETTING_DEFINITIONS keys.
     * @param remove - ADMIN_SETTING_DEFINITIONS keys to drop from the config file, so
     *   they fall back to their defaults. Not validated: any field can be reset,
     *   including ones that refuse `null`.
     * @returns Updated snapshot with effects describing which fields changed.
     * @throws Error with validation message if any field is invalid.
     */
    async updateConfig(
        patch: Record<string, unknown>,
        remove: readonly string[] = [],
    ): Promise<RuntimeConfigUpdateResult> {
        // Wrap in the serialization queue
        return new Promise<RuntimeConfigUpdateResult>((resolve, reject) => {
            this._updateQueue = this._updateQueue.then(async () => {
                try {
                    const result = await this._applyUpdate(patch, remove);
                    resolve(result);
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    /**
     * Internal: validate, write, reload.
     * Called inside the serialization queue.
     */
    private async _applyUpdate(
        patch: Record<string, unknown>,
        remove: readonly string[] = [],
    ): Promise<RuntimeConfigUpdateResult> {
        // Change the file (atomic; computed again if another write got in first)
        let effects: ConfigChangeEffect[] = [];
        await updateConfigFile(this._configPath, existing => {
            const updated = updateConfigFileSettings(existing, patch, remove);
            effects = updated.effects;
            return updated.config;
        });
        this.refresh();
        this._revision++;
        return { ...this.notify(), effects };
    }

    /** `coc-server` saved the config: `snapshot` is its JSON. Only the owner of the settings saves them. */
    saved(_snapshot: string): void {
        throw new Error('coc-server saved the config, but this server owns the settings');
    }

    protected replace(snapshot: RuntimeConfigSnapshot): void {
        ({ config: this._config, sources: this._sources, revision: this._revision } = snapshot);
    }

    /** Tell the listeners about the config as it is now. */
    protected notify(): RuntimeConfigSnapshot {
        const snapshot = this.getSnapshot();

        for (const listener of this._listeners) {
            try {
                listener(snapshot);
            } catch {
                // Listener errors must not block the update
            }
        }

        return snapshot;
    }

    // ── Listeners ────────────────────────────────────────────────────────

    /** Register a listener that will be called after each successful update. */
    onChange(listener: ConfigChangeListener): () => void {
        this._listeners.add(listener);
        return () => {
            this._listeners.delete(listener);
        };
    }

    /** Remove all listeners (for cleanup/tests). */
    removeAllListeners(): void {
        this._listeners.clear();
    }
}
