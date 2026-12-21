import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { SandboxPluginSnapshot } from '@plusplusoneplusplus/coc-shared/coc';
import { accountsTokenResolver, getPluginService, GLOBAL_SKILLS_PLUGIN_ID } from '../plugins';
import { GitHubSource } from '../plugins/github-source';
import { isValidPluginName, readPluginManifest, type PluginManifestSummary } from '../plugins/plugin-manifest';
import { extractGitHubTarball } from '../plugins/tar-extract';

export const SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024;
const safePath = (value: string) => value.length > 0 && !value.includes('\\')
    && !value.includes(':') && !value.includes('\0') && !value.startsWith('/')
    && value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..'
        && !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
const relativePath = z.string().refine(safePath, 'Invalid relative path');
const name = relativePath.refine(value => !value.includes('/'), 'Invalid name');
const file = z.object({
    path: relativePath,
    content: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
    executable: z.boolean().optional(),
}).strict();
const repoPart = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(value => value !== '.' && value !== '..');
const snapshotSchema = z.object({
    globalEnabled: z.boolean(),
    globalDisabledSkills: z.array(z.string()),
    globalSkills: z.array(z.object({ name, files: z.array(file) }).strict()),
    plugins: z.array(z.object({
        id: z.string().refine(value => {
            const parts = value.split('@');
            return parts.length === 2 && parts.every(isValidPluginName);
        }, 'Invalid plugin id'),
        source: z.discriminatedUnion('kind', [
            z.object({
                kind: z.literal('github'),
                host: z.string().regex(/^[A-Za-z0-9.-]+$/),
                owner: repoPart,
                repo: repoPart,
                sha: z.string().regex(/^[a-f0-9]{40}$/),
                path: relativePath.optional(),
            }).strict(),
            z.object({ kind: z.literal('files'), files: z.array(file) }).strict(),
        ]),
    }).strict()),
}).strict();

export function parseSandboxPluginSnapshot(value: unknown): SandboxPluginSnapshot {
    const json = JSON.stringify(value);
    if (!json || Buffer.byteLength(json) > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) {
        throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
    }
    const snapshot = snapshotSchema.parse(value);
    if (new Set(snapshot.plugins.map(plugin => plugin.id)).size !== snapshot.plugins.length
        || new Set(snapshot.globalSkills.map(skill => skill.name)).size !== snapshot.globalSkills.length) {
        throw new Error('Sandbox plugin snapshot contains duplicate names');
    }
    return snapshot;
}

export function parseSandboxPluginSnapshotJson(json: string): SandboxPluginSnapshot {
    if (Buffer.byteLength(json) > SANDBOX_PLUGIN_SNAPSHOT_MAX_BYTES) {
        throw new Error('Sandbox plugin snapshot exceeds the 4 MB limit');
    }
    return parseSandboxPluginSnapshot(JSON.parse(json));
}

const rootFor = (dataDir: string, workspaceId: string) => path.join(dataDir, 'repos', workspaceId, 'sandbox-plugins');
const sandboxId = (workspaceId: string) => /^sandbox-[A-Za-z0-9_-]+$/.test(workspaceId);

/** Save the first request's snapshot; retries must not replace its policy. */
export async function saveSandboxPluginSnapshot(dataDir: string, workspaceId: string, value: unknown): Promise<void> {
    if (!sandboxId(workspaceId)) throw new Error('Invalid sandbox workspace id');
    const snapshot = parseSandboxPluginSnapshot(value);
    const root = rootFor(dataDir, workspaceId);
    await fs.mkdir(root, { recursive: true });
    const temporary = path.join(root, `snapshot-${randomUUID()}.tmp`);
    try {
        await fs.writeFile(temporary, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
        await fs.link(temporary, path.join(root, 'snapshot.json'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
        await fs.rm(temporary, { force: true });
    }
}

async function writeFiles(root: string, files: SandboxPluginSnapshot['globalSkills'][number]['files']): Promise<void> {
    for (const file of files) {
        const target = path.join(root, ...file.path.split('/'));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, Buffer.from(file.content, 'base64'), { mode: file.executable ? 0o755 : 0o644 });
    }
}

export interface PreparedSandboxPlugins {
    globalEnabled: boolean;
    globalDisabledSkills: string[];
    globalSkillsDir: string;
    plugins: Array<{ id: string; dir: string; manifest: PluginManifestSummary; hasSkills: boolean }>;
}

const pending = new Map<string, Promise<PreparedSandboxPlugins | undefined>>();

/** Materialize a remote sandbox's snapshot once, without changing the host's plugin store. */
export async function sandboxPlugins(dataDir: string, workspaceId: string | undefined): Promise<PreparedSandboxPlugins | undefined> {
    if (!workspaceId || !sandboxId(workspaceId)) return undefined;
    const root = rootFor(dataDir, workspaceId);
    const existing = pending.get(root);
    if (existing) return existing;
    const work = prepare(dataDir, root).finally(() => pending.delete(root));
    pending.set(root, work);
    return work;
}

async function prepare(dataDir: string, root: string): Promise<PreparedSandboxPlugins | undefined> {
    let json: string;
    try {
        json = await fs.readFile(path.join(root, 'snapshot.json'), 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    const snapshot = parseSandboxPluginSnapshotJson(json);
    const prepared = path.join(root, 'prepared');
    const marker = path.join(prepared, 'ready');
    if (!await fs.access(marker).then(() => true, () => false)) {
        const staging = await fs.mkdtemp(path.join(root, 'staging-'));
        try {
            for (const skill of snapshot.globalSkills) {
                await writeFiles(path.join(staging, 'global', skill.name), skill.files);
            }
            const github = new GitHubSource(accountsTokenResolver(dataDir));
            for (const [index, plugin] of snapshot.plugins.entries()) {
                const dir = path.join(staging, 'plugins', String(index), plugin.id.split('@')[0]);
                if (plugin.source.kind === 'files') {
                    await writeFiles(dir, plugin.source.files);
                } else {
                    const { host, owner, repo, sha, path: subdir } = plugin.source;
                    await extractGitHubTarball(await github.tarball({ host, owner, repo }, sha), dir, { subdir });
                }
                await readPluginManifest(dir, plugin.id.split('@')[0]);
            }
            await fs.writeFile(path.join(staging, 'ready'), '');
            await fs.rm(prepared, { recursive: true, force: true });
            await fs.rename(staging, prepared);
        } finally {
            await fs.rm(staging, { recursive: true, force: true });
        }
    }
    const plugins = await Promise.all(snapshot.plugins.map(async (plugin, index) => {
        const dir = path.join(prepared, 'plugins', String(index), plugin.id.split('@')[0]);
        const manifest = await readPluginManifest(dir, plugin.id.split('@')[0]);
        return { id: plugin.id, dir, manifest, hasSkills: manifest.components.skills.length > 0 };
    }));
    return {
        globalEnabled: snapshot.globalEnabled,
        globalDisabledSkills: snapshot.globalDisabledSkills,
        globalSkillsDir: path.join(prepared, 'global'),
        plugins,
    };
}

/** Apply sandbox and chat overrides without inheriting the host's global plugin choices. */
export async function enabledSandboxPlugins(
    dataDir: string,
    workspaceId: string | undefined,
    chatId: string | undefined,
): Promise<PreparedSandboxPlugins | undefined> {
    const snapshot = await sandboxPlugins(dataDir, workspaceId);
    if (!snapshot) return undefined;
    const enablement = await getPluginService(dataDir).enablement();
    const setting = (id: string) => (chatId ? enablement.chats[chatId]?.[id] : undefined)
        ?? (workspaceId ? enablement.projects[workspaceId]?.[id] : undefined);
    return {
        ...snapshot,
        globalEnabled: snapshot.globalEnabled && setting(GLOBAL_SKILLS_PLUGIN_ID) !== false,
        plugins: snapshot.plugins.filter(plugin => setting(plugin.id) !== false),
    };
}
