/**
 * Project settings > Skills and MCP: the project's own skills and MCP servers
 * (kept in the project's folder on its server) and the ones each of its repos
 * brings. The project's own can be added, switched on/off and removed; a
 * repo's can be switched on/off for this project (the repo is not changed).
 * Global ones come from plugins and are not listed here; a project server
 * wins over another definition of the same name.
 *
 * Everything goes through ExtensionService on the server that owns the
 * project, with the project id as the repo: a skill's on/off is its
 * repo_setting; a project server's is the `enabled` flag in the project's
 * `.vscode/mcp.json`, a repo server's the project's MCP policy (its list of
 * servers that are on). Adds go to the project's skills folder and
 * `.vscode/mcp.json` (source "workspace"). The project's sandbox threads get
 * the same set (server side).
 */

import { useCallback, useEffect, useState } from 'react';
import { create } from '@bufbuild/protobuf';
import { FieldMaskSchema } from '@bufbuild/protobuf/wkt';
import { ExtensionKind, ExtensionService, ExtensionSetting, InstallAction, SkillOrigin, type Extension, type McpPolicy } from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';

const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';
const PILL = 'rounded-full bg-[#ececec] px-1.5 text-[11px] font-medium text-[#616161] dark:bg-[#2d2d2d] dark:text-[#a0a0a0]';
const BUTTON = 'rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:bg-[#f0f0f0] disabled:opacity-50 dark:border-[#444] dark:hover:bg-[#2d2d2d]';
const INPUT = 'w-full rounded-md border border-[#d4d4d4] bg-transparent px-2 py-1 text-[12px] dark:border-[#444]';

export interface ProjectSkill {
    name: string;
    description: string;
    enabled: boolean;
    /** The repo that brings it; unset for the project's own. */
    repo?: string;
}

export interface ProjectMcpServer {
    name: string;
    /** Transport and command line or URL. */
    detail: string;
    enabled: boolean;
    /** Why it isn't used, or needs attention. */
    note?: string;
    /** A remote server that needs a sign-in. */
    needsSignIn: boolean;
    /** The repo that brings it; unset for the project's own. */
    repo?: string;
}

/** The project's own first, then each repo's, by name. */
const byOwner = (a: { name: string; repo?: string }, b: { name: string; repo?: string }) =>
    (a.repo ?? '').localeCompare(b.repo ?? '') || a.name.localeCompare(b.name);

/** The project's own installed skills (its folder's .github/skills) and its repos' skills. */
export function projectSkills(extensions: readonly Extension[]): ProjectSkill[] {
    return extensions
        .filter(x => x.installed && (x.origin === SkillOrigin.REPO || x.origin === SkillOrigin.PROJECT_REPO))
        .map((x): ProjectSkill => {
            const repo = x.origin === SkillOrigin.PROJECT_REPO ? (x.originRepoName || x.source || 'repo') : undefined;
            return { name: x.name, description: x.description, enabled: x.enabled, ...(repo ? { repo } : {}) };
        })
        .sort(byOwner);
}

/** The project's own MCP servers (its folder's .vscode/mcp.json) and its repos' servers. */
export function projectMcpServers(extensions: readonly Extension[]): ProjectMcpServer[] {
    return extensions
        .filter(x => x.mcp?.source === 'workspace' || x.mcp?.source === 'member')
        .map((x): ProjectMcpServer => {
            const m = x.mcp!;
            const repo = m.source === 'member' ? (m.member?.name || m.member?.workspaceId || x.source || 'repo') : undefined;
            const stdio = m.transport === 'stdio' || (!m.url && !!m.command);
            const target = stdio ? [m.command, ...m.args].filter(Boolean).join(' ') : m.url;
            const needsSignIn = !stdio && x.enabled && m.effective && (m.status === 'auth' || m.authStatus === 'required' || m.authStatus === 'expired');
            const note = !m.effective ? 'Project server used' : !x.enabled ? undefined : needsSignIn ? 'Needs sign-in' : m.status === 'err' ? 'Error' : undefined;
            return {
                name: x.name, enabled: x.enabled, needsSignIn,
                detail: [m.transport, target].filter(Boolean).join(' · '),
                ...(note ? { note } : {}),
                ...(repo ? { repo } : {}),
            };
        })
        .sort(byOwner);
}

/**
 * The project's list of servers that are on after switching one: undefined
 * means no list (every server on). Turning one off with no list starts one
 * from every server the project sees; a list that holds them all is dropped.
 */
export function nextEnabledServers(policy: { serversRestricted: boolean; enabledServers: readonly string[] } | undefined, all: readonly string[], name: string, on: boolean): string[] | undefined {
    const current = policy?.serversRestricted ? policy.enabledServers : all;
    const next = on ? [...new Set([...current, name])] : current.filter(n => n !== name);
    return all.every(n => next.includes(n)) ? undefined : next.sort();
}

/** `KEY=value` lines to an env map; blank lines and lines without `=` are skipped. */
export function parseEnvLines(text: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const line of text.split('\n')) {
        const at = line.indexOf('=');
        const key = at > 0 ? line.slice(0, at).trim() : '';
        if (key) {env[key] = line.slice(at + 1).trim();}
    }
    return env;
}

/** A command line split on spaces, keeping "quoted parts" together. */
export function splitCommandLine(text: string): string[] {
    return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
}

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'loaded'; items: T[]; names: string[]; policy?: McpPolicy };

function useProjectList<T>(projectId: string, baseUrl: string | undefined, kind: ExtensionKind, pick: (x: readonly Extension[]) => T[]) {
    const [loaded, setLoaded] = useState<Loaded<T>>({ state: 'loading' });
    const [version, setVersion] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        createRpcClient(ExtensionService, rpcTargetForBaseUrl(baseUrl))
            .listExtensions({ kinds: [kind], repoId: projectId }, { signal: controller.signal })
            .then(res => {
                if (controller.signal.aborted) {return;}
                setLoaded({ state: 'loaded', items: pick(res.extensions), names: res.extensions.map(x => x.name), ...(res.mcpPolicy ? { policy: res.mcpPolicy } : {}) });
            })
            .catch(err => { if (!controller.signal.aborted) setLoaded({ state: 'error', message: getSpaCocClientErrorMessage(err, 'Could not load.') }); });
        return () => controller.abort();
        // `pick` is a module-level function.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, baseUrl, kind, version]);
    return { loaded, reload: useCallback(() => setVersion(v => v + 1), []) };
}

function Switch({ label, checked, disabled, onChange, testId }: { label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; testId: string }) {
    return <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} data-testid={testId} onChange={e => onChange(e.target.checked)} />;
}

function Block<T>({ title, sub, empty, loaded, testId, action, children, row }: {
    title: string; sub: string; empty: string; loaded: Loaded<T>; testId: string; action: React.ReactNode; children?: React.ReactNode; row: (item: T) => React.ReactNode;
}) {
    return (
        <div className="flex flex-col gap-1" data-testid={testId}>
            <div className="flex items-center gap-2">
                <div className="text-[13px] font-medium">{title}</div>
                <div className="ml-auto">{action}</div>
            </div>
            <div className={MUTED}>{sub}</div>
            {children}
            {loaded.state === 'loading' && <div className={cn('py-2', MUTED)}>Loading…</div>}
            {loaded.state === 'error' && <div role="alert" className="py-2 text-[12px] text-[#dc2626]">{loaded.message}</div>}
            {loaded.state === 'loaded' && loaded.items.length === 0 && <div className={cn('py-2', MUTED)} data-testid={`${testId}-empty`}>{empty}</div>}
            {loaded.state === 'loaded' && loaded.items.length > 0 && (
                <ul className="m-0 mt-1 flex list-none flex-col divide-y divide-[#ececec] p-0 dark:divide-[#333]" data-testid={`${testId}-list`}>{loaded.items.map(row)}</ul>
            )}
        </div>
    );
}

function AddSkillForm({ onAdd, onCancel }: { onAdd: (source: string) => Promise<void>; onCancel: () => void }) {
    const [source, setSource] = useState('');
    const [busy, setBusy] = useState(false);
    return (
        <form className="my-1 flex flex-col gap-1.5 rounded-md border border-[#e5e5e5] p-2 dark:border-[#3c3c3c]" data-testid="project-settings-add-skill"
            onSubmit={e => { e.preventDefault(); setBusy(true); void onAdd(source.trim()).finally(() => setBusy(false)); }}>
            <input className={INPUT} placeholder="GitHub or ClawHub URL, or a folder on the server" value={source} aria-label="Skill source"
                onChange={e => setSource(e.target.value)} data-testid="project-settings-add-skill-source" autoFocus />
            <div className="flex justify-end gap-2">
                <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
                <button type="submit" className={BUTTON} disabled={busy || !source.trim()} data-testid="project-settings-add-skill-submit">{busy ? 'Adding…' : 'Add'}</button>
            </div>
        </form>
    );
}

function AddServerForm({ onAdd, onCancel }: { onAdd: (x: { name: string; transport: string; commandLine: string; url: string; env: string }) => Promise<void>; onCancel: () => void }) {
    const [name, setName] = useState('');
    const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
    const [commandLine, setCommandLine] = useState('');
    const [url, setUrl] = useState('');
    const [env, setEnv] = useState('');
    const [busy, setBusy] = useState(false);
    const ready = name.trim() && (transport === 'stdio' ? commandLine.trim() : url.trim());
    return (
        <form className="my-1 flex flex-col gap-1.5 rounded-md border border-[#e5e5e5] p-2 dark:border-[#3c3c3c]" data-testid="project-settings-add-server"
            onSubmit={e => { e.preventDefault(); setBusy(true); void onAdd({ name: name.trim(), transport, commandLine, url: url.trim(), env }).finally(() => setBusy(false)); }}>
            <div className="flex gap-2">
                <input className={INPUT} placeholder="Name" value={name} aria-label="Server name" onChange={e => setName(e.target.value)} data-testid="project-settings-add-server-name" autoFocus />
                <select className={cn(INPUT, 'w-auto')} value={transport} aria-label="Transport" onChange={e => setTransport(e.target.value as 'stdio' | 'http')} data-testid="project-settings-add-server-transport">
                    <option value="stdio">Command (stdio)</option>
                    <option value="http">URL (HTTP)</option>
                </select>
            </div>
            {transport === 'stdio'
                ? <input className={cn(INPUT, 'font-mono')} placeholder="npx -y @playwright/mcp" value={commandLine} aria-label="Command"
                    onChange={e => setCommandLine(e.target.value)} data-testid="project-settings-add-server-command" />
                : <input className={cn(INPUT, 'font-mono')} placeholder="https://example.com/mcp" value={url} aria-label="URL"
                    onChange={e => setUrl(e.target.value)} data-testid="project-settings-add-server-url" />}
            <textarea className={cn(INPUT, 'font-mono')} rows={2} placeholder="Environment, one KEY=value per line (optional)" value={env} aria-label="Environment"
                onChange={e => setEnv(e.target.value)} data-testid="project-settings-add-server-env" />
            <div className="flex justify-end gap-2">
                <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
                <button type="submit" className={BUTTON} disabled={busy || !ready} data-testid="project-settings-add-server-submit">{busy ? 'Adding…' : 'Add'}</button>
            </div>
        </form>
    );
}

export function ProjectRepoExtensions({ projectId, baseUrl }: { projectId: string; baseUrl?: string }) {
    const skills = useProjectList(projectId, baseUrl, ExtensionKind.SKILL, projectSkills);
    const servers = useProjectList(projectId, baseUrl, ExtensionKind.MCP_SERVER, projectMcpServers);
    const [adding, setAdding] = useState<'skill' | 'server' | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const client = useCallback(() => createRpcClient(ExtensionService, rpcTargetForBaseUrl(baseUrl)), [baseUrl]);

    const run = async (key: string, action: () => Promise<void>, after: () => void) => {
        setBusy(key); setError(null); setNotice(null);
        try {
            await action();
            after();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, 'That did not work.'));
        } finally {
            setBusy(null);
        }
    };
    const mask = (...paths: string[]) => create(FieldMaskSchema, { paths });

    const toggleSkill = (skill: ProjectSkill, on: boolean) => run(`skill:${skill.name}`, async () => {
        await client().updateExtension({
            extension: { id: `skill:${skill.name}`, kind: ExtensionKind.SKILL, repoSetting: on ? ExtensionSetting.ON : ExtensionSetting.OFF },
            updateMask: mask('repo_setting'), repoId: projectId,
        });
    }, skills.reload);
    const removeSkill = (skill: ProjectSkill) => run(`skill:${skill.name}`, async () => {
        await client().deleteExtension({ id: `skill:${skill.name}`, repoId: projectId });
    }, skills.reload);
    const addSkill = (source: string) => run('add-skill', async () => {
        const res = await client().installExtension({ kind: ExtensionKind.SKILL, source, repoId: projectId });
        const ok = (a: InstallAction) => a === InstallAction.INSTALLED || a === InstallAction.REPLACED;
        const added = res.results.filter(r => ok(r.action)).map(r => r.name);
        const failed = res.results.filter(r => !ok(r.action));
        if (!added.length && failed.length) {throw new Error(failed.map(r => `${r.name}: ${r.reason}`).join('; '));}
        if (!added.length) {throw new Error('No skills found there.');}
        setNotice(`Added ${added.join(', ')}.`);
    }, () => { setAdding(null); skills.reload(); });

    const toggleServer = (server: ProjectMcpServer, on: boolean) => run(`mcp:${server.name}`, async () => {
        const list = servers.loaded.state === 'loaded' ? servers.loaded : undefined;
        if (!server.repo) {
            await client().updateExtension({
                extension: { id: `mcp:${server.name}`, kind: ExtensionKind.MCP_SERVER, enabled: on },
                updateMask: mask('enabled'), repoId: projectId,
            });
            // A project server the project's list leaves out stays off until the list has it.
            if (!on || !list?.policy?.serversRestricted || list.policy.enabledServers.includes(server.name)) {return;}
        }
        const enabled = nextEnabledServers(list?.policy, list?.names ?? [server.name], server.name, on);
        await client().updateExtension({
            extension: { kind: ExtensionKind.MCP_SERVER, mcpPolicy: { serversRestricted: enabled !== undefined, enabledServers: enabled ?? [] } },
            updateMask: mask('mcp_policy.enabled_servers'), repoId: projectId,
        });
    }, servers.reload);
    const removeServer = (server: ProjectMcpServer) => run(`mcp:${server.name}`, async () => {
        await client().deleteExtension({ id: `mcp:${server.name}`, repoId: projectId });
    }, servers.reload);
    const addServer = (x: { name: string; transport: string; commandLine: string; url: string; env: string }) => run('add-server', async () => {
        const [command, ...args] = splitCommandLine(x.commandLine);
        await client().installExtension({
            kind: ExtensionKind.MCP_SERVER, repoId: projectId,
            extension: {
                name: x.name,
                mcp: x.transport === 'stdio'
                    ? { transport: 'stdio', command, args, env: parseEnvLines(x.env), source: 'workspace' }
                    : { transport: 'http', url: x.url, env: parseEnvLines(x.env), source: 'workspace' },
            },
        });
    }, () => { setAdding(null); servers.reload(); });
    const signIn = (server: ProjectMcpServer) => run(`mcp:${server.name}`, async () => {
        const res = await client().createMcpAuthRequest({ serverName: server.name, repoId: projectId });
        if (res.alreadyAuthenticated) {setNotice(`${server.name} is already signed in.`); return;}
        if (res.request?.authorizationUrl) {window.open(res.request.authorizationUrl, '_blank', 'noopener,noreferrer');}
    }, servers.reload);

    const removeButton = (label: string, key: string, onClick: () => void, testId: string) => (
        <button type="button" className={cn(BUTTON, 'border-transparent text-[#616161] dark:text-[#a0a0a0]')} aria-label={label} title={label}
            disabled={busy === key} onClick={onClick} data-testid={testId}>Remove</button>
    );

    return (
        <div className="flex flex-col gap-5" data-testid="project-settings-extensions">
            <div>
                <h3 className="m-0 text-[14px] font-semibold">Skills and MCP</h3>
                <p className={cn('m-0 mt-1', MUTED)}>
                    The project's own skills and MCP servers, and the ones its repos bring (marked with the repo's name). Every chat and
                    thread in the project uses the ones that are on, and a project server wins over another with the same name. Switching
                    a repo's item off only affects this project; global ones come from plugins.
                </p>
            </div>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]" data-testid="project-settings-extensions-error">{error}</div>}
            {notice && <div className={MUTED} data-testid="project-settings-extensions-notice">{notice}</div>}
            <Block title="Skills" sub="Instructions the agent loads when a task needs them." empty="No skills in this project or its repos yet."
                loaded={skills.loaded} testId="project-settings-skills"
                action={adding !== 'skill' && <button type="button" className={BUTTON} onClick={() => setAdding('skill')} data-testid="project-settings-add-skill-btn">Add skill</button>}
                row={s => (
                    <li key={`${s.repo ?? ''}/${s.name}`} className="py-2" data-testid="project-settings-skill">
                        <div className="flex items-center gap-2">
                            <span className={cn('font-mono text-[13px]', !s.enabled && 'opacity-60')}>{s.name}</span>
                            {s.repo && <span className={PILL} title={`From the ${s.repo} repo`} data-testid="project-settings-skill-repo">{s.repo}</span>}
                            <span className="ml-auto flex items-center gap-1">
                                {!s.repo && removeButton(`Remove ${s.name}`, `skill:${s.name}`, () => void removeSkill(s), 'project-settings-skill-remove')}
                                <Switch label={s.name} checked={s.enabled} disabled={busy === `skill:${s.name}`} onChange={on => void toggleSkill(s, on)} testId="project-settings-skill-switch" />
                            </span>
                        </div>
                        {s.description && <div className={cn('mt-0.5 line-clamp-2', MUTED, !s.enabled && 'opacity-60')}>{s.description}</div>}
                    </li>
                )}>
                {adding === 'skill' && <AddSkillForm onAdd={addSkill} onCancel={() => setAdding(null)} />}
            </Block>
            <Block title="MCP servers" sub="Tools the agent can call: a local command or a remote URL." empty="No MCP servers in this project or its repos yet."
                loaded={servers.loaded} testId="project-settings-mcp"
                action={adding !== 'server' && <button type="button" className={BUTTON} onClick={() => setAdding('server')} data-testid="project-settings-add-server-btn">Add server</button>}
                row={s => (
                    <li key={`${s.repo ?? ''}/${s.name}`} className="py-2" data-testid="project-settings-mcp-server">
                        <div className="flex items-center gap-2">
                            <span className={cn('font-mono text-[13px]', !s.enabled && 'opacity-60')}>{s.name}</span>
                            {s.repo && <span className={PILL} title={`From the ${s.repo} repo`} data-testid="project-settings-mcp-repo">{s.repo}</span>}
                            {s.note && <span className={PILL}>{s.note}</span>}
                            <span className="ml-auto flex items-center gap-1">
                                {s.needsSignIn && <button type="button" className={BUTTON} disabled={busy === `mcp:${s.name}`} onClick={() => void signIn(s)} data-testid="project-settings-mcp-sign-in">Sign in</button>}
                                {!s.repo && removeButton(`Remove ${s.name}`, `mcp:${s.name}`, () => void removeServer(s), 'project-settings-mcp-remove')}
                                {<Switch label={s.name} checked={s.enabled} disabled={busy === `mcp:${s.name}`} onChange={on => void toggleServer(s, on)} testId="project-settings-mcp-switch" />}
                            </span>
                        </div>
                        {s.detail && <div className={cn('mt-0.5 break-all font-mono', MUTED, !s.enabled && 'opacity-60')}>{s.detail}</div>}
                    </li>
                )}>
                {adding === 'server' && <AddServerForm onAdd={addServer} onCancel={() => setAdding(null)} />}
            </Block>
        </div>
    );
}
