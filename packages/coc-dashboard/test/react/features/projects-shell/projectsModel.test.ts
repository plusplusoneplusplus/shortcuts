/**
 * Tests for the Projects shell's pure model: project sections, chat/thread
 * trees, thread state and routes.
 */

import { describe, it, expect } from 'vitest';
import { sandboxThread } from '../../../helpers/sandbox-rpc';
import {
    shellRouteSelectionId,
    GLOBAL_WORKSPACE_ID,
    statusLine,
    buildChats,
    buildProjectSections,
    chatTitle,
    chatHash,
    scheduleHash,
    SCHEDULED_HASH,
    findChatForTask,
    findProject,
    isUnread,
    seenStampFor,
    NEW_GLOBAL_CHAT_HASH,
    newChatHash,
    parseShellRoute,
    artifactHash,
    splitProjects,
    projectHash,
    projectOwnChatHash,
    turnIndexFromHash,
    readPinned,
    resolvePinned,
    threadState,
    usageLimitRetryLine,
    togglePinned,
    writePinned,
    type ProcessSummaryLike,
    panelThreadFromHash,
    withPanelThread,
    linkedChatProcessId,
    panelThreadPageHash,
    projectThreadIdForChat,
    projectThreadPageHash,
} from '../../../../src/react/features/projects-shell/projectsModel';
import { buildInbox } from '../../../../src/react/features/projects-shell/InboxView';
import { folderName } from '../../../../src/react/features/projects-shell/projectActions';

it('routes the Plugins and Skills page without selecting a project', () => {
    expect(parseShellRoute('#plugins')).toEqual({ kind: 'plugins' });
    expect(shellRouteSelectionId('#plugins')).toBeNull();
});

describe('buildProjectSections', () => {
    it('lists local repos and groups, skipping My Work and other virtual workspaces', () => {
        const sections = buildProjectSections([
            { id: 'ws-b', name: 'beta', rootPath: '/r/beta' },
            { id: 'group-coc', name: 'CoC', rootPath: '/d/repos/group-coc', virtual: true },
            { id: 'my_work', name: 'My Work', virtual: true },
            { id: 'ws-a', name: 'alpha', rootPath: '/r/alpha' },
        ]);
        expect(sections).toHaveLength(1);
        expect(sections[0].label).toBe('Local');
        expect(sections[0].projects.map(p => [p.name, p.kind])).toEqual([
            ['CoC', 'group'], ['alpha', 'repo'], ['beta', 'repo'],
        ]);
        expect(sections[0].projects[1].rootPath).toBe('/r/alpha');
        expect(sections[0].projects[0].rootPath).toBeUndefined();
    });

    it('puts remote projects under their server with a qualified selection id', () => {
        const sections = buildProjectSections(
            [{ id: 'ws-a', name: 'alpha' }],
            [
                { id: 'ws-x', name: 'infra', baseUrl: 'http://devbox', remote: { serverId: 'devbox-id', serverLabel: 'devbox', connection: 'offline' } },
                { id: 'group-g', name: 'Remote group', virtual: true, baseUrl: 'http://devbox', remote: { serverId: 'devbox-id', serverLabel: 'devbox' } },
            ],
        );
        expect(sections.map(s => [s.label, s.remote])).toEqual([['Local', false], ['devbox', true]]);
        const [group, repo] = sections[1].projects;
        expect(group).toMatchObject({ kind: 'group', workspaceId: 'group-g', baseUrl: 'http://devbox', serverLabel: 'devbox' });
        expect(repo.selectionId).toBe('remote:devbox-id:ws-x');
        expect(repo.offline).toBe(true);
        expect(repo).toMatchObject({ serverId: 'devbox-id', connection: 'offline' });
        // The section carries its server for the connection dot (from its first project).
        expect(sections[1]).toMatchObject({ serverId: 'devbox-id', baseUrl: 'http://devbox' });
        expect(findProject(sections, 'remote:devbox-id:ws-x')).toBe(repo);
        expect(findProject(sections, 'missing')).toBeNull();
    });

    it('keeps the local section even with no projects, and drops duplicates', () => {
        expect(buildProjectSections([])).toEqual([{ label: 'Local', remote: false, projects: [] }]);
        const dup = buildProjectSections([{ id: 'ws-a', name: 'a' }, { id: 'ws-a', name: 'a again' }]);
        expect(dup[0].projects).toHaveLength(1);
    });
});

describe('splitProjects', () => {
    it('keeps groups as projects per server and moves single repos to one flat list', () => {
        const { projectSections, repos } = splitProjects(buildProjectSections(
            [{ id: 'ws-a', name: 'alpha' }, { id: 'group-p', name: 'P', virtual: true }],
            [{ id: 'ws-x', name: 'infra', baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox' } }],
        ));
        expect(projectSections.map(s => [s.label, s.projects.map(p => p.name)])).toEqual([['Local', ['P']], ['devbox', []]]);
        expect(repos.map(r => r.name)).toEqual(['alpha', 'infra']);
    });

    it('reads icon and color for projects and moves archived ones out of the list', () => {
        const { projectSections, archived } = splitProjects(buildProjectSections([
            { id: 'group-a', name: 'Active', virtual: true, projectIcon: 'rocket', projectColor: 'blue' },
            { id: 'group-z', name: 'Old', virtual: true, archivedAt: '2026-12-12T05:00:00Z' },
            { id: 'ws-r', name: 'repo', projectIcon: 'rocket' },
        ]));
        expect(projectSections[0].projects).toEqual([expect.objectContaining({ name: 'Active', icon: 'rocket', color: 'blue' })]);
        expect(projectSections[0].projects[0].archived).toBeUndefined();
        expect(archived.map(p => [p.name, p.archived])).toEqual([['Old', true]]);
    });
});

describe('threadState', () => {
    // The server counts only questions still open (a running turn's, or posted ones after it ended).
    it.each(['completed', 'failed'] as const)('waits on the user for a posted question after %s', status => {
        expect(threadState({ id: 'chat', status, pendingAskUserCount: 2 })).toBe('needs-you');
    });
    it('shows a cancelled chat as cancelled even with questions', () => {
        expect(threadState({ id: 'chat', status: 'cancelled', pendingAskUserCount: 2 })).toBe('cancelled');
    });
    it('maps process status and pending questions', () => {
        expect(threadState({ id: '1', status: 'running' })).toBe('working');
        expect(threadState({ id: '1', status: 'running', pendingAskUserCount: 1 })).toBe('needs-you');
        expect(threadState({ id: '1', status: 'queued' })).toBe('queued');
        expect(threadState({ id: '1', status: 'failed' })).toBe('failed');
        expect(threadState({ id: '1', status: 'cancelled' })).toBe('cancelled');
        expect(threadState({ id: '1', status: 'completed' })).toBe('done');
    });
    it('shows a failed chat that waits for a usage limit as waiting, other failures as failed', () => {
        const retryAt = '2026-12-14T09:07:00Z';
        expect(threadState({ id: '1', status: 'failed', usageLimitRetryAt: retryAt })).toBe('limited');
        expect(usageLimitRetryLine(retryAt, Date.parse(retryAt))).toMatch(/^Retries at \d{1,2}:07/);
        expect(threadState({ id: '1', status: 'failed', usageLimitRetryAt: 'soon' })).toBe('failed');
        expect(threadState({ id: '1', status: 'failed' })).toBe('failed');
        expect(threadState({ id: '1', status: 'running', usageLimitRetryAt: retryAt })).toBe('working');
    });
    it('includes the day for a weekly usage limit', () => {
        const now = new Date(2026, 11, 11, 8).getTime();
        const retry = new Date(2026, 11, 18, 9, 7);
        expect(usageLimitRetryLine(retry.toISOString(), now)).toBe(`Retries at ${retry.toLocaleString([], {
            weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        })}`);
    });
});

describe('buildChats', () => {
    const summaries: ProcessSummaryLike[] = [
        { id: 'a', title: 'Plan', status: 'completed', startTime: '2026-12-10T10:00:00Z', activityAt: '2026-12-10T10:05:00Z' },
        { id: 'a1', title: 'Split file', status: 'running', parentProcessId: 'a', startTime: '2026-12-10T10:01:00Z', activityAt: '2026-12-10T12:00:00Z' },
        { id: 'a2', title: 'Fix test', status: 'failed', parentProcessId: 'a', startTime: '2026-12-10T10:02:00Z' },
        { id: 'a1x', title: 'Nested', status: 'completed', parentProcessId: 'a1', startTime: '2026-12-10T10:03:00Z' },
        { id: 'b', promptPreview: 'Other chat', status: 'completed', startTime: '2026-12-10T11:00:00Z' },
        { id: 'c', title: 'Archived', archived: true, startTime: '2026-12-10T13:00:00Z' },
        { id: 'orphan', title: 'Parent gone', parentProcessId: 'zzz', startTime: '2026-12-10T09:00:00Z' },
    ];

    it('nests spawned sessions under their root, in spawn order, depth-first', () => {
        const chats = buildChats(summaries);
        const plan = chats.find(c => c.summary.id === 'a')!;
        expect(plan.threads.map(t => [t.summary.id, t.depth])).toEqual([['a1', 0], ['a1x', 1], ['a2', 0]]);
        expect(plan.attention).toBe(1);
        expect(plan.threads[0].state).toBe('working');
    });

    it('sorts by latest activity anywhere in the tree and skips archived roots', () => {
        const chats = buildChats(summaries);
        expect(chats.map(c => c.summary.id)).toEqual(['a', 'b', 'orphan']);
        expect(chats[1].title).toBe('Other chat');
    });

    it('survives a parent cycle', () => {
        const chats = buildChats([
            { id: 'x', parentProcessId: 'y' },
            { id: 'y', parentProcessId: 'x' },
            { id: 'r' },
        ]);
        expect(chats.map(c => c.summary.id)).toEqual(['r']);
    });

    it('finds the chat that owns a task', () => {
        const chats = buildChats(summaries);
        expect(findChatForTask(chats, 'a1x')?.chat.summary.id).toBe('a');
        expect(findChatForTask(chats, 'a1x')?.thread?.summary.id).toBe('a1x');
        expect(findChatForTask(chats, 'b')?.thread).toBeNull();
        expect(findChatForTask(chats, 'nope')).toBeNull();
    });
});

describe('chatTitle', () => {
    const STYLE_BLOCK = '<chat-style>\nSelected style: Direct.\nLead with the answer or action, then only what the user needs.\n</chat-style>';
    // promptPreview is cut at 80 characters, so an old preview ends inside the block.
    const cutPreview = `${STYLE_BLOCK}\n\nFix the title`.substring(0, 77) + '...';

    it('never shows the hidden style block of a stopped chat', () => {
        expect(chatTitle({ id: 'x', status: 'cancelled', promptPreview: cutPreview })).toBe('Untitled chat');
        expect(chatTitle({ id: 'x', status: 'cancelled', promptPreview: `${STYLE_BLOCK}\n\nFix the title` })).toBe('Fix the title');
    });

    it('prefers custom and generated titles over the prompt', () => {
        expect(chatTitle({ id: 'x', customTitle: 'Mine', title: 'Generated', promptPreview: 'Prompt' })).toBe('Mine');
        expect(chatTitle({ id: 'x', title: 'Generated', promptPreview: cutPreview })).toBe('Generated');
    });
});

describe('project own-chat links', () => {
    it('lands on the project page and keeps the link params', () => {
        expect(projectOwnChatHash('group-coc', '#repos/group-coc/chats/own')).toBe('#repos/group-coc/project');
        expect(projectOwnChatHash('group-coc', '#repos/group-coc/chats/own?thread=t1&turnIndex=2')).toBe('#repos/group-coc/project?thread=t1&turnIndex=2');
        expect(projectOwnChatHash('remote:srv:group-coc', '#repos/x/chats/own?turn=1')).toBe(projectHash('remote:srv:group-coc') + '?turn=1');
    });

    it('reads the turn a link jumps to', () => {
        expect(turnIndexFromHash('#repos/g/project?turnIndex=7')).toBe(7);
        expect(turnIndexFromHash('#repos/g/project?thread=t&turn=0')).toBe(0);
        expect(turnIndexFromHash('#repos/g/project?turnIndex=x')).toBeUndefined();
        expect(turnIndexFromHash('#repos/g/project')).toBeUndefined();
    });
});

describe('routes', () => {
    it('round-trips project, new-thread and thread hashes, including remote ids', () => {
        const remote = 'remote:devbox:ws-x';
        expect(parseShellRoute(projectHash(remote))).toEqual({ kind: 'project', selectionId: remote });
        expect(parseShellRoute(newChatHash('ws-a'))).toEqual({ kind: 'new-chat', selectionId: 'ws-a' });
        expect(parseShellRoute(chatHash(remote, 'queue_1'))).toEqual({ kind: 'chat', selectionId: remote, taskId: 'queue_1' });
    });

    it('reads classic hashes and falls back to home', () => {
        expect(parseShellRoute('#repos/ws-a')).toEqual({ kind: 'project', selectionId: 'ws-a' });
        expect(parseShellRoute('#repos/ws-a/explorer/100%.md')).toEqual({ kind: 'project', selectionId: 'ws-a' });
        expect(parseShellRoute('#repos/group-ai/explorer/100%.md')).toEqual({ kind: 'invalid' });
        expect(parseShellRoute('#repos/%ZZ/explorer/file.md')).toEqual({ kind: 'invalid' });
        expect(parseShellRoute('#repos/ws-a/git')).toEqual({ kind: 'project', selectionId: 'ws-a' });
        expect(parseShellRoute('#repos/ws-a/activity/p1?x=1')).toEqual({ kind: 'chat', selectionId: 'ws-a', taskId: 'p1' });
        expect(parseShellRoute('#inbox')).toEqual({ kind: 'inbox' });
        expect(parseShellRoute('#projects')).toEqual({ kind: 'projects' });
        expect(parseShellRoute('#artifacts')).toEqual({ kind: 'artifacts' });
        expect(parseShellRoute('#artifacts/ws%2F1/a%201')).toEqual({ kind: 'artifacts', open: { selectionId: 'ws/1', artifactId: 'a 1' } });
        expect(parseShellRoute(artifactHash('ws/1', 'a 1'))).toEqual({ kind: 'artifacts', open: { selectionId: 'ws/1', artifactId: 'a 1' } });
        expect(parseShellRoute('#artifacts/ws-only')).toEqual({ kind: 'artifacts' });
        expect(parseShellRoute('#scheduled')).toEqual({ kind: 'scheduled' });
        expect(parseShellRoute(scheduleHash('remote:arm:ws/1', 'repo:nightly')))
            .toEqual({ kind: 'scheduled', open: { selectionId: 'remote:arm:ws/1', scheduleId: 'repo:nightly' } });
        expect(scheduleHash('ws-1', 'sch-1')).toBe(`${SCHEDULED_HASH}/ws-1/sch-1`);
        expect(parseShellRoute('#search')).toEqual({ kind: 'search' });
        expect(parseShellRoute(NEW_GLOBAL_CHAT_HASH)).toEqual({ kind: 'new-chat', selectionId: 'global-workspace-00' });
        expect(parseShellRoute('')).toEqual({ kind: 'home' });
        expect(parseShellRoute('#admin')).toEqual({ kind: 'home' });
    });

    it('holds chat reference links for the reference route instead of falling back to home', () => {
        const hash = '#chat-references/srv/sandbox-sb1/queue_1';
        expect(parseShellRoute(hash)).toEqual({ kind: 'chat-reference', hash });
        expect(shellRouteSelectionId(hash)).toBeNull();
    });
});

describe('buildInbox', () => {
    it('keeps needs-you, recent failures and working threads in that order', () => {
        const now = Date.parse('2026-12-10T12:00:00Z');
        const items = buildInbox([
            { id: 'w', status: 'running', activityAt: '2026-12-10T11:59:00Z' },
            { id: 'old-fail', status: 'failed', activityAt: '2026-12-08T11:00:00Z' },
            { id: 'fail', status: 'failed', activityAt: '2026-12-10T11:00:00Z' },
            { id: 'ask', status: 'running', pendingAskUserCount: 2, activityAt: '2026-12-10T10:00:00Z' },
            { id: 'done', status: 'completed' },
            { id: 'arch', status: 'running', archived: true },
        ], now);
        expect(items.map(i => i.summary.id)).toEqual(['ask', 'fail', 'w']);
    });

    it('leaves out failures someone resolved', () => {
        const now = Date.parse('2026-12-10T12:00:00Z');
        const items = buildInbox([
            { id: 'fail', status: 'failed', activityAt: '2026-12-10T11:00:00Z', resolution: { resolved: true, at: '2026-12-10T11:30:00Z' } },
        ], now);
        expect(items).toEqual([]);
    });
});

describe('folderName', () => {
    it('takes the last segment on either separator', () => {
        expect(folderName('/home/me/src/app/')).toBe('app');
        expect(folderName('C:\\work\\repo')).toBe('repo');
        expect(folderName('  notes ')).toBe('notes');
    });
});

describe('pinned', () => {
    it('toggles newest first and survives storage round trips and bad data', () => {
        const store = new Map<string, string>();
        const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
        expect(readPinned(storage)).toEqual([]);
        let pins = togglePinned([], 'chat:a');
        pins = togglePinned(pins, 'project:p');
        expect(pins).toEqual(['project:p', 'chat:a']);
        writePinned(pins, storage);
        expect(readPinned(storage)).toEqual(['project:p', 'chat:a']);
        expect(togglePinned(pins, 'chat:a')).toEqual(['project:p']);
        store.set('coc-projects-shell-pinned', '{bad');
        expect(readPinned(storage)).toEqual([]);
        store.set('coc-projects-shell-pinned', '["x", 3]');
        expect(readPinned(storage)).toEqual(['x']);
    });

    it('resolves keys in pin order and skips unknown ones', () => {
        const projects = buildProjectSections([{ id: 'group-a', name: 'A', virtual: true }])[0].projects;
        const chats = buildChats([{ id: 'c1', title: 'One', status: 'completed' }]);
        const entries = resolvePinned(['chat:c1', 'project:missing', 'project:group-a', 'other'], projects, chats);
        expect(entries.map(e => e.kind === 'project' ? e.project.name : e.chat.title)).toEqual(['One', 'A']);
    });
});

describe('read state', () => {
    it('stamps finished chats with their end time and leaves running ones alone', () => {
        expect(seenStampFor({ status: 'completed', endTime: '2026-12-12T10:00:00Z' })).toBe('2026-12-12T10:00:00.000Z');
        expect(seenStampFor({ status: 'failed', endTime: '2026-12-12T10:00:00.000Z' })).toBe('2026-12-12T10:00:00.000Z');
        expect(seenStampFor({ status: 'running', endTime: '2026-12-12T10:00:00Z' })).toBeNull();
        expect(seenStampFor({ status: 'completed' })).toBeNull();
    });

    it('is unread until the seen stamp matches the latest end time', () => {
        const chat = { id: 'c1', status: 'completed', endTime: '2026-12-12T10:00:00Z' };
        expect(isUnread(chat, {})).toBe(true);
        expect(isUnread(chat, { c1: '2026-12-12T10:00:00.000Z' })).toBe(false);
        // A new turn finished after it was read.
        expect(isUnread({ ...chat, endTime: '2026-12-12T11:00:00Z' }, { c1: '2026-12-12T10:00:00.000Z' })).toBe(true);
        expect(isUnread({ ...chat, status: 'running' }, {})).toBe(false);
    });
});

describe('statusLine', () => {
    it('drops markdown markers and collapses spaces', () => {
        expect(statusLine('## Summary **PR 12** opened - CI green')).toBe('Summary PR 12 opened - CI green');
        expect(statusLine('- first item > quoted 1. step')).toBe('first item > quoted 1. step');
        expect(statusLine(undefined)).toBe('');
        expect(statusLine('Error: Copilot SDK error: Working directory /Users/me/.coc/sandboxes/sb2e6889b7f881 does not exist or is not a directory.'))
            .toBe("This thread's sandbox was closed. Start a new thread to continue.");
        expect(statusLine('Plain text stays')).toBe('Plain text stays');
    });
});

describe('shellRouteSelectionId', () => {
    it('returns the project selection for project and chat routes', () => {
        expect(shellRouteSelectionId('#repos/ws-one/project')).toBe('ws-one');
        expect(shellRouteSelectionId('#repos/ws-one/chats')).toBe('ws-one');
        expect(shellRouteSelectionId('#repos/ws-one/chats/queue_1')).toBe('ws-one');
        expect(shellRouteSelectionId('#repos/remote%3Asrv%3Aws-x/remote-chats/link-1')).toBe('remote:srv:ws-x');
    });

    it('returns null for pages with no project', () => {
        expect(shellRouteSelectionId('')).toBeNull();
        expect(shellRouteSelectionId('#inbox')).toBeNull();
        expect(shellRouteSelectionId('#projects')).toBeNull();
        expect(shellRouteSelectionId(`#repos/${GLOBAL_WORKSPACE_ID}/chats`)).toBeNull();
    });
});

describe('panel thread in the hash', () => {
    it('reads the open panel thread and keeps the route itself unchanged', () => {
        expect(panelThreadFromHash('#repos/g1/chats/orch?thread=t%201')).toBe('t 1');
        expect(panelThreadFromHash('#repos/g1/chats/orch?agent=a&thread=t2')).toBe('t2');
        expect(panelThreadFromHash('#repos/g1/chats/orch')).toBeNull();
        expect(panelThreadFromHash('#repos/g1/chats/orch?thread=')).toBeNull();
        expect(parseShellRoute('#repos/g1/chats/orch?thread=t2')).toEqual({ kind: 'chat', selectionId: 'g1', taskId: 'orch' });
    });

    it('sets and clears the thread without touching other params', () => {
        expect(withPanelThread('#repos/g1/project', 't 1')).toBe('#repos/g1/project?thread=t+1');
        expect(withPanelThread('#repos/g1/chats/orch?agent=a', 't2')).toBe('#repos/g1/chats/orch?agent=a&thread=t2');
        expect(withPanelThread('#repos/g1/chats/orch?agent=a&thread=t2', null)).toBe('#repos/g1/chats/orch?agent=a');
        expect(withPanelThread('#repos/g1/chats/orch?thread=t2', null)).toBe('#repos/g1/chats/orch');
        expect(panelThreadFromHash(withPanelThread('#x', 't 1'))).toBe('t 1');
    });
});

describe('"View thread" links in a project', () => {
    it('reads the chat a thread link opens', () => {
        expect(linkedChatProcessId('#chat-references/srv/sandbox-sb1/queue_1')).toBe('queue_1');
        expect(linkedChatProcessId('#chat-references/srv/ws%2F1/q%201')).toBe('q 1');
        expect(linkedChatProcessId('#repos/group-coc/chats/queue_2')).toBe('queue_2');
        // Artifact links, other routes and malformed references are not thread links.
        expect(linkedChatProcessId('#chat-references/srv/ws/q/artifacts/a.md')).toBeNull();
        expect(linkedChatProcessId('#chat-references/srv/ws')).toBeNull();
        expect(linkedChatProcessId('#repos/group-coc/project')).toBeNull();
        expect(linkedChatProcessId('#repos/group-coc/chats')).toBeNull();
        expect(linkedChatProcessId('https://example.com')).toBeNull();
        expect(linkedChatProcessId(null)).toBeNull();
    });

    it('maps a chat id to the project thread row that shows it', () => {
        const rows = [
            { id: 'queue_local' },
            { id: 'sandbox:link1', linkId: 'link1' },
            { id: 'sandbox:link1:queue_child', linkId: 'link1', processId: 'queue_child' },
        ];
        const links = [{ id: 'link1', chatId: 'queue_linked' }, { id: 'link2', chatId: '' }];
        expect(projectThreadIdForChat('queue_local', rows, links)).toBe('queue_local');
        expect(projectThreadIdForChat('queue_linked', rows, links)).toBe('sandbox:link1');
        expect(projectThreadIdForChat('queue_child', rows, links)).toBe('sandbox:link1:queue_child');
        expect(projectThreadIdForChat('sandbox:link1', rows, links)).toBe('sandbox:link1');
        expect(projectThreadIdForChat('queue_unknown', rows, links)).toBeNull();
        expect(projectThreadIdForChat('queue_linked', rows)).toBeNull();
    });

    it('opens a thread\'s full page the way the Inbox does (narrow screens)', () => {
        const links = [
            { id: 'link1', chatId: 'queue_linked', workspaceId: 'sandbox-sb1', sandboxId: 'sb1', sandboxChats: [{ chatId: 'queue_child' }] },
            { id: 'link2', sandboxId: 'sb2' },
        ];
        const chats = buildChats([{ id: 'queue_local', status: 'completed', promptPreview: 'Local' } as ProcessSummaryLike]);
        expect(projectThreadPageHash('group-p', 'queue_linked', chats, links)).toBe('#repos/group-p/remote-chats/link1');
        expect(projectThreadPageHash('group-p', 'queue_child', chats, links)).toBe('#repos/group-p/remote-chats/link1/queue_child');
        // A chat the links don't list yet, in a project sandbox the link names.
        expect(projectThreadPageHash('group-p', 'queue_new', chats, links, '#chat-references/srv/sandbox-sb2/queue_new')).toBe('#repos/group-p/remote-chats/link2/queue_new');
        expect(projectThreadPageHash('group-p', 'queue_local', chats, links)).toBe('#repos/group-p/chats/queue_local');
        expect(projectThreadPageHash('group-p', 'queue_new', chats, links, '#chat-references/srv/sandbox-other/queue_new')).toBeNull();
        expect(projectThreadPageHash('group-p', 'queue_unknown', chats, links)).toBeNull();
    });

    it('reads the proto SandboxThread the project lists (chatId, sandboxChats[].chatId)', () => {
        // Regression: the links are SandboxThread messages; matching an old `processId`
        // field sent narrow screens to the wrong page (the project chat, or a child path).
        const links = [sandboxThread({ id: 'link1', chatId: 'queue_linked', workspaceId: 'sandbox-sb1', sandboxId: 'sb1', sandboxChats: [{ chatId: 'queue_child', title: 'Child' }] })];
        expect(projectThreadPageHash('group-p', 'queue_linked', [], links)).toBe('#repos/group-p/remote-chats/link1');
        expect(projectThreadPageHash('group-p', 'queue_child', [], links)).toBe('#repos/group-p/remote-chats/link1/queue_child');
    });

    it('turns a Threads panel row id into its full page', () => {
        expect(panelThreadPageHash('group-p', 'queue_local')).toBe('#repos/group-p/chats/queue_local');
        expect(panelThreadPageHash('group-p', 'sandbox:link1')).toBe('#repos/group-p/remote-chats/link1');
        expect(panelThreadPageHash('group-p', 'sandbox:link1:queue_child')).toBe('#repos/group-p/remote-chats/link1/queue_child');
    });
});

describe('buildProjectSections with remote read failures', () => {
    const failure = { serverId: 'arm-id', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm', message: 'This server runs an older CoC version. Update it to see its projects.', outdated: true };

    it('keeps an online server section with no projects when its list failed', () => {
        const sections = buildProjectSections([{ id: 'ws-a', name: 'alpha' }], [], [failure]);
        expect(sections.map(s => s.label)).toEqual(['Local', 'ubuntu-arm']);
        expect(sections[1]).toEqual({
            label: 'ubuntu-arm', remote: true, serverId: 'arm-id', baseUrl: 'http://arm', connection: 'online',
            projects: [], error: { message: failure.message, outdated: true },
        });
    });

    it('attaches the error to a section that still has cached projects', () => {
        const sections = buildProjectSections([], [
            { id: 'group-g', name: 'Cached', virtual: true, baseUrl: 'http://arm', remote: { serverId: 'arm-id', serverLabel: 'ubuntu-arm', connection: 'online' } },
        ], [{ ...failure, message: 'database is locked', outdated: false }]);
        expect(sections[1].projects.map(p => p.name)).toEqual(['Cached']);
        expect(sections[1].error).toEqual({ message: 'database is locked', outdated: false });
    });

    it('adds no section or error for servers without failures', () => {
        const sections = buildProjectSections([], [
            { id: 'group-g', name: 'G', virtual: true, baseUrl: 'http://devbox', remote: { serverId: 'd', serverLabel: 'devbox', connection: 'offline' } },
        ]);
        expect(sections.map(s => s.label)).toEqual(['Local', 'devbox']);
        expect(sections[1].error).toBeUndefined();
        expect(sections[1].connection).toBe('offline');
    });
});
