/**
 * The runtime config while `coc-server` owns the `settings` store: it holds
 * the live config (`rust/server/src/live_config.rs`) and this server keeps a
 * copy, because its settings are read without waiting. Every answer and the
 * `config-saved` event bring the whole snapshot.
 */
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { internalChannel, storeOwner, type ConfigChangeEffect } from '@plusplusoneplusplus/coc-native';
import { getConfigFilePath } from '../config';
import { RuntimeConfigService, type RuntimeConfigSnapshot, type RuntimeConfigUpdateResult } from './runtime-config-service';

type FrontSnapshot = RuntimeConfigSnapshot & { effects: ConfigChangeEffect[] };

const call = async (op: string, body: Record<string, unknown>) =>
    JSON.parse(await internalChannel().call<string>('settings', op, body)) as FrontSnapshot;

export class FrontRuntimeConfigService extends RuntimeConfigService {
    static async open(configPath: string, fileConfig?: CLIConfig): Promise<FrontRuntimeConfigService> {
        return new FrontRuntimeConfigService({ configPath, snapshot: await call('open-config', { configPath, config: fileConfig }) });
    }

    override async setRuntimeAddress(host: string, port: number): Promise<void> {
        this.take(await call('set-address', { host, port }));
    }

    override async updateConfig(patch: Record<string, unknown>, remove: readonly string[] = []): Promise<RuntimeConfigUpdateResult> {
        const { effects, ...saved } = await call('update-config', { set: patch, remove });
        this.take(saved);
        return { ...saved, effects };
    }

    override saved(snapshot: string): void {
        this.take(JSON.parse(snapshot) as FrontSnapshot);
    }

    /** Answers and events can overtake each other: an older snapshot is passed over. */
    private take({ config, sources, revision }: RuntimeConfigSnapshot): void {
        if (revision < this.revision) {return;}
        const changed = revision > this.revision;
        this.replace({ config, sources, revision });
        if (changed) {this.notify();}
    }
}

/** The config service of the process that owns the settings. */
export async function openRuntimeConfig(options: { configPath?: string; fileConfig?: CLIConfig }): Promise<RuntimeConfigService> {
    return storeOwner('settings') === 'server'
        ? FrontRuntimeConfigService.open(options.configPath ?? getConfigFilePath(), options.fileConfig)
        : new RuntimeConfigService(options);
}
