/**
 * `coc plugin ...`: manage Claude and Copilot plugins in CoC's own store
 * (~/.coc/plugins). GitHub downloads use the connected account the accounts
 * resolver picks for each repo.
 *
 *   coc plugin marketplace add <owner/repo[#ref] | url | folder>
 *   coc plugin marketplace list | refresh [name] | remove <name> [--force]
 *   coc plugin browse [marketplace]
 *   coc plugin install <plugin@marketplace | owner/repo[:path][#ref] | folder>
 *   coc plugin list | update [id] [--all] | remove <id> [--delete-data]
 *   coc plugin enable|disable <id> [--project <id> | --chat <id>]
 */

import * as os from 'os';
import * as path from 'path';
import { getPluginService } from '../server/plugins';
import type { EnablementScope, PluginService } from '../server/plugins';

function dataDir(): string {
    return process.env.COC_DATA_DIR || path.join(os.homedir(), '.coc');
}

async function run(fn: (service: PluginService) => Promise<void>, service = getPluginService(dataDir())): Promise<number> {
    try {
        await fn(service);
        return 0;
    } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        return 1;
    }
}

export interface PluginCommandOptions { service?: PluginService }

export function executeMarketplaceAdd(source: string, opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const m = await s.addMarketplace(source);
        console.log(`Added marketplace ${m.name} (${m.catalog.length} plugins)${m.fetchedWith ? ` using ${m.fetchedWith}` : ''}`);
    }, opts.service);
}

export function executeMarketplaceList(opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const markets = await s.listMarketplaces();
        if (!markets.length) { console.log('No marketplaces added.'); return; }
        for (const m of markets) {
            const where = m.source.kind === 'github' ? `${m.source.owner}/${m.source.repo}${m.source.ref ? `#${m.source.ref}` : ''}` : m.source.path;
            console.log(`${m.name}  ${where}  ${m.catalog.length} plugins${m.sha ? `  @${m.sha.slice(0, 7)}` : ''}`);
        }
    }, opts.service);
}

export function executeMarketplaceRefresh(name: string | undefined, opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const names = name ? [name] : (await s.listMarketplaces()).map(m => m.name);
        for (const n of names) {
            const m = await s.refreshMarketplace(n);
            console.log(`Refreshed ${m.name} (${m.catalog.length} plugins)`);
        }
    }, opts.service);
}

export function executeMarketplaceRemove(name: string, options: { force?: boolean } & PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        await s.removeMarketplace(name, { force: options.force });
        console.log(`Removed marketplace ${name}`);
    }, options.service);
}

export function executePluginBrowse(marketplace: string | undefined, opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const entries = await s.browse(marketplace);
        if (!entries.length) { console.log('No plugins found.'); return; }
        for (const e of entries) {
            const flags = [e.installed ? 'installed' : '', e.supported ? '' : 'not supported yet'].filter(Boolean).join(', ');
            console.log(`${e.id}${e.version ? ` ${e.version}` : ''}${flags ? `  [${flags}]` : ''}${e.description ? `\n    ${e.description}` : ''}`);
        }
    }, opts.service);
}

export function executePluginInstall(spec: string, opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const p = await s.install(spec);
        const c = p.manifest.components;
        const runs = [c.hooks ? 'hooks' : '', c.mcpServers.length ? `MCP servers (${c.mcpServers.join(', ')})` : '', c.lspServers ? 'language servers' : '', c.bin ? 'bin/ executables' : ''].filter(Boolean);
        console.log(`Installed ${p.id}${p.version ? ` ${p.version}` : ''}, on for every chat`);
        if (runs.length) console.log(`  Runs on this machine: ${runs.join(', ')}`);
    }, opts.service);
}

export function executePluginList(opts: PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const plugins = await s.list();
        if (!plugins.length) { console.log('No plugins installed.'); return; }
        const enablement = await s.enablement();
        for (const p of plugins) {
            const on = enablement.global[p.id] ?? true;
            const update = p.update ? `  update available${p.update.version ? ` (${p.update.version})` : ''}${p.update.needsConfirm ? ', adds hooks or servers' : ''}` : '';
            console.log(`${p.id}${p.version ? ` ${p.version}` : ''}  ${on ? 'enabled' : 'disabled'}  ${p.manifest.providers.join(', ') || 'no supported provider'}${update}`);
        }
    }, opts.service);
}

export function executePluginUpdate(id: string | undefined, options: { all?: boolean } & PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const results = id ? [await s.update(id)].filter(r => r !== null) : await s.checkUpdates({ apply: options.all === true });
        if (!results.length) { console.log('Everything is up to date.'); return; }
        for (const r of results) {
            const to = r.to.version ?? r.to.sha?.slice(0, 7) ?? 'latest';
            console.log(r.applied ? `Updated ${r.id} to ${to}` : `Update available for ${r.id}: ${to}${r.to.needsConfirm ? ' (adds hooks or servers; run coc plugin update <id>)' : ''}`);
        }
    }, options.service);
}

export function executePluginRemove(id: string, options: { deleteData?: boolean } & PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        await s.remove(id, { deleteData: options.deleteData });
        console.log(`Removed ${id}`);
    }, options.service);
}

export function executePluginEnable(id: string, enabled: boolean, options: { project?: string; chat?: string } & PluginCommandOptions = {}): Promise<number> {
    return run(async s => {
        const scope: EnablementScope = options.chat ? 'chat' : options.project ? 'project' : 'global';
        await s.setEnabled(id, scope, enabled, options.chat ?? options.project);
        console.log(`${enabled ? 'Enabled' : 'Disabled'} ${id}${scope === 'global' ? '' : ` for ${scope} ${options.chat ?? options.project}`}`);
    }, options.service);
}
