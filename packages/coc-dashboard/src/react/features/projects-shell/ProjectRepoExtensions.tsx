/**
 * Project settings > Skills and MCP: the skills and MCP servers the project's
 * own repos define (each member repo's skills folder and .vscode/mcp.json),
 * read-only. Global, bundled and server-wide ones are left out: every chat
 * has those. Read from ExtensionService on the server that owns the project,
 * with the project id as the repo, which answers what its chats see.
 */

import { useEffect, useState } from 'react';
import { ExtensionKind, ExtensionService, SkillOrigin, type Extension } from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';

const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';
const PILL = 'rounded-full bg-[#ececec] px-1.5 text-[11px] font-medium text-[#616161] dark:bg-[#2d2d2d] dark:text-[#a0a0a0]';

export interface ProjectRepoSkill {
    name: string;
    description: string;
    repo: string;
    enabled: boolean;
}

export interface ProjectRepoMcpServer {
    name: string;
    repo: string;
    /** Transport and command line or URL. */
    detail: string;
    /** Why it isn't used, if it isn't. */
    note?: string;
}

const byRepoThenName = (a: { repo: string; name: string }, b: { repo: string; name: string }) =>
    a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name);

/** Installed skills that come from one of the project's member repos. */
export function projectRepoSkills(extensions: readonly Extension[]): ProjectRepoSkill[] {
    return extensions
        .filter(x => x.installed && x.origin === SkillOrigin.PROJECT_REPO)
        .map(x => ({ name: x.name, description: x.description, repo: x.originRepoName || x.source, enabled: x.enabled }))
        .sort(byRepoThenName);
}

/** MCP servers defined in one of the project's member repos' configs. */
export function projectRepoMcpServers(extensions: readonly Extension[]): ProjectRepoMcpServer[] {
    return extensions
        .filter(x => x.mcp?.source === 'member')
        .map(x => {
            const m = x.mcp!;
            const stdio = m.transport === 'stdio' || (!m.url && !!m.command);
            const target = stdio ? [m.command, ...m.args].filter(Boolean).join(' ') : m.url;
            const note = !m.effective ? (m.overriddenBy ? `Overridden by ${m.overriddenBy}` : 'Overridden')
                : !x.enabled || m.status === 'off' ? 'Off'
                    : m.status === 'auth' ? 'Needs sign-in'
                        : m.status === 'err' ? 'Error' : undefined;
            return {
                name: x.name, repo: m.member?.name || m.member?.workspaceId || '',
                detail: [m.transport, target].filter(Boolean).join(' · '),
                ...(note ? { note } : {}),
            };
        })
        .sort(byRepoThenName);
}

type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'loaded'; items: T[] };

function useProjectList<T>(projectId: string, baseUrl: string | undefined, kind: ExtensionKind, pick: (x: readonly Extension[]) => T[]): Loaded<T> {
    const [loaded, setLoaded] = useState<Loaded<T>>({ state: 'loading' });
    useEffect(() => {
        const controller = new AbortController();
        setLoaded({ state: 'loading' });
        createRpcClient(ExtensionService, rpcTargetForBaseUrl(baseUrl))
            .listExtensions({ kinds: [kind], repoId: projectId }, { signal: controller.signal })
            .then(res => { if (!controller.signal.aborted) setLoaded({ state: 'loaded', items: pick(res.extensions) }); })
            .catch(err => { if (!controller.signal.aborted) setLoaded({ state: 'error', message: getSpaCocClientErrorMessage(err, 'Could not load.') }); });
        return () => controller.abort();
        // `pick` is a module-level function.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [projectId, baseUrl, kind]);
    return loaded;
}

function ListBlock<T>({ title, sub, empty, loaded, testId, row }: {
    title: string; sub: string; empty: string; loaded: Loaded<T>; testId: string; row: (item: T) => React.ReactNode;
}) {
    return (
        <div className="flex flex-col gap-1" data-testid={testId}>
            <div className="text-[13px] font-medium">{title}</div>
            <div className={MUTED}>{sub}</div>
            {loaded.state === 'loading' && <div className={cn('py-2', MUTED)}>Loading…</div>}
            {loaded.state === 'error' && <div role="alert" className="py-2 text-[12px] text-[#dc2626]">{loaded.message}</div>}
            {loaded.state === 'loaded' && loaded.items.length === 0 && <div className={cn('py-2', MUTED)} data-testid={`${testId}-empty`}>{empty}</div>}
            {loaded.state === 'loaded' && loaded.items.length > 0 && (
                <ul className="m-0 mt-1 flex list-none flex-col divide-y divide-[#ececec] p-0 dark:divide-[#333]">{loaded.items.map(row)}</ul>
            )}
        </div>
    );
}

export function ProjectRepoExtensions({ projectId, baseUrl }: { projectId: string; baseUrl?: string }) {
    const skills = useProjectList(projectId, baseUrl, ExtensionKind.SKILL, projectRepoSkills);
    const servers = useProjectList(projectId, baseUrl, ExtensionKind.MCP_SERVER, projectRepoMcpServers);
    return (
        <div className="flex flex-col gap-5" data-testid="project-settings-extensions">
            <div>
                <h3 className="m-0 text-[14px] font-semibold">Skills and MCP</h3>
                <p className={cn('m-0 mt-1', MUTED)}>What the project's repos bring to every chat here. Change them in each repo.</p>
            </div>
            <ListBlock title="Skills" sub="From each repo's skills folder." empty="None of the project's repos has skills."
                loaded={skills} testId="project-settings-skills"
                row={s => (
                    <li key={`${s.repo}/${s.name}`} className={cn('py-2', !s.enabled && 'opacity-60')} data-testid="project-settings-skill">
                        <div className="flex items-center gap-2">
                            <span className="font-mono text-[13px]">{s.name}</span>
                            {!s.enabled && <span className={PILL}>Off</span>}
                            <span className={cn('ml-auto', MUTED)}>{s.repo}</span>
                        </div>
                        {s.description && <div className={cn('mt-0.5 line-clamp-2', MUTED)}>{s.description}</div>}
                    </li>
                )} />
            <ListBlock title="MCP servers" sub="From each repo's .vscode/mcp.json." empty="None of the project's repos has MCP servers."
                loaded={servers} testId="project-settings-mcp"
                row={s => (
                    <li key={`${s.repo}/${s.name}`} className={cn('py-2', s.note && 'opacity-60')} data-testid="project-settings-mcp-server">
                        <div className="flex items-center gap-2">
                            <span className="font-mono text-[13px]">{s.name}</span>
                            {s.note && <span className={PILL}>{s.note}</span>}
                            <span className={cn('ml-auto', MUTED)}>{s.repo}</span>
                        </div>
                        {s.detail && <div className={cn('mt-0.5 break-all font-mono', MUTED)}>{s.detail}</div>}
                    </li>
                )} />
        </div>
    );
}
