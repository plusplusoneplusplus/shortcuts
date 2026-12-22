import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ChatKind, ChatMode, ChatSchema, ChatState, CompactionPhase, CompactionSource, MessageSchema, Role, ToolCallStatus, ChecklistItemStatus, type Chat, type Message } from '../gen/coc/v1/chat_pb';
import { sandboxRunLocation, serverRunLocation } from '../run-location';
import { addToolMeanings } from '../tool-meaning';
import { recordDocumentId } from '../document-ids';
import { ModelChoiceSchema } from '../gen/coc/v1/common_pb';
import { ChecksState, PullRequestState } from '../gen/coc/v1/pull_request_pb';
import { DocumentKind, FileSchema, type DocumentInfoSchema, type File } from '../gen/coc/v1/file_pb';
import { ProjectSchema, RepoSchema, type Project, type Repo } from '../gen/coc/v1/project_pb';
import { ModelSchema } from '../gen/coc/v1/provider_pb';
import type { MockProvider } from './mock-providers';
import { AutomationActionKind, AutomationRunStatus, AutomationSchema, AutomationSource, AutomationState, type Automation } from '../gen/coc/v1/automation_pb';

/** Everything the mock server serves. Tests may build their own instead. */
export interface MockData {
    projects: Project[];
    /** Every repo the server knows; projects pick theirs from these. */
    repos: Repo[];
    /** Where a project's threads can run. */
    /** Values Project.run_server_id may take: this computer, a local sandbox, a remote server. */
    runServerIds: string[];
    chats: Chat[];
    messages: Message[];
    providers: MockProvider[];
    /** Artifacts-root files (artifacts and canvases) with their content. */
    documents: { file: File; content: string }[];
    automations: Automation[];
    defaultProvider: string;
}

const MINUTE = 60_000;

/** A small, fixed data set: two projects, a few chats in each state, and global chats. */
/** The mock server's machine name in run locations. */
export const MOCK_MACHINE = 'mock-server';
/** The workspace global chats (and their artifacts) live in. */
export const MOCK_GLOBAL_WORKSPACE = 'global-workspace-00';

export function defaultMockData(now: Date = new Date()): MockData {
    const at = (minutesAgo: number) => timestampFromDate(new Date(now.getTime() - minutesAgo * MINUTE));
    const sonnet = create(ModelChoiceSchema, { provider: 'claude', model: 'sonnet', effort: 'medium' });

    const repos = [
        create(RepoSchema, { id: 'repo-shortcuts', name: 'shortcuts', rootPath: '/Users/mock/src/shortcuts', remoteUrl: 'https://github.com/example/shortcuts' }),
        create(RepoSchema, { id: 'repo-ios', name: 'coc-ios', rootPath: '/Users/mock/src/coc-ios', remoteUrl: 'https://github.com/example/coc-ios' }),
        create(RepoSchema, { id: 'repo-blog', name: 'blog', rootPath: '/Users/mock/src/blog' }),
        create(RepoSchema, { id: 'repo-notes', name: 'notes', rootPath: '/Users/mock/src/notes' }),
    ];
    const repo = (id: string) => create(RepoSchema, repos.find(r => r.id === id)!);
    const runServerIds = ['', 'local', 'server-devbox'];

    const projects = [
        create(ProjectSchema, {
            id: 'proj-coc', name: 'CoC', icon: 'code', color: 'blue', pinned: true,
            repos: [repo('repo-shortcuts'), repo('repo-ios')],
            usageLimitAutoRetry: true,
            instructions: 'Design before code. Keep PRs small.',
            projectChatModel: sonnet, threadModel: sonnet,
            projectChatId: 'chat-coc-project', updatedAt: at(2), needsYouCount: 1,
        }),
        create(ProjectSchema, {
            id: 'proj-blog', name: 'Blog', icon: 'book', color: 'green',
            repos: [repo('repo-blog')], runServerId: 'local',
            updatedAt: at(180),
        }),
    ];

    const chat = (init: MessageInitShape<typeof ChatSchema> & { id: string; title: string; minutesAgo: number }) => {
        const { minutesAgo, ...rest } = init;
        return create(ChatSchema, { kind: ChatKind.CHAT, state: ChatState.IDLE, model: sonnet, mode: ChatMode.AUTOPILOT, contextPercent: 12, createdAt: at(minutesAgo + 30), updatedAt: at(minutesAgo),
            runLocation: serverRunLocation(MOCK_MACHINE), ...rest });
    };
    const chats = [
        chat({ id: 'chat-coc-project', kind: ChatKind.PROJECT_CHAT, projectId: 'proj-coc', title: 'CoC', preview: 'Started two threads for the iOS app.', minutesAgo: 2,
            checklist: { title: 'iOS app', items: [
                { text: 'Protos', status: ChecklistItemStatus.DONE },
                { text: 'Live data', status: ChecklistItemStatus.IN_PROGRESS },
                { text: 'App icon', status: ChecklistItemStatus.PENDING },
            ] } }),
        chat({ id: 'chat-coc-api', kind: ChatKind.THREAD, projectId: 'proj-coc', parentChatId: 'chat-coc-project', title: 'Move the API to Protobuf', state: ChatState.WORKING, statusLine: 'Running tests', minutesAgo: 1,
            workRepoIds: ['repo-shortcuts'],
            checklist: { items: [
                { text: 'Write the chat protos', status: ChecklistItemStatus.DONE },
                { text: 'Running the contract tests', status: ChecklistItemStatus.IN_PROGRESS },
                { text: 'Open the PR', status: ChecklistItemStatus.PENDING },
            ] },
            // Runs in its own sandbox on this server; compacted once by /compact.
            runLocation: sandboxRunLocation({ machine: MOCK_MACHINE, sandboxId: 'sbxapi', branch: 'coc/move-api-to-protobuf', sandboxStatus: 'ready' }),
            compaction: { state: 'completed', startedAt: at(4), completedAt: at(4), messagesRemoved: 42, tokensRemoved: 61000, summary: 'Protos for Project, Chat and Provider are done; contract tests next.' },
            pullRequests: [{ number: 1312, url: 'https://github.com/example/shortcuts/pull/1312', title: 'coc-api: chat search, PR badges and schedules', state: PullRequestState.OPEN, checks: ChecksState.FAILING, repo: 'example/shortcuts', repoId: 'repo-shortcuts' }] }),
        chat({ id: 'chat-coc-icon', kind: ChatKind.THREAD, projectId: 'proj-coc', parentChatId: 'chat-coc-project', title: 'Add an app icon', state: ChatState.NEEDS_YOU, unread: true, minutesAgo: 5,
            pendingQuestion: { id: 'q-icon', text: 'Which icon style?', options: ['Monogram', 'Glyph'], recommended: 0, allowText: true }, pendingQuestions: [{ id: 'q-icon', text: 'Which icon style?', options: ['Monogram', 'Glyph'], recommended: 0, allowText: true }] }),
        chat({ id: 'chat-coc-release', kind: ChatKind.THREAD, projectId: 'proj-coc', parentChatId: 'chat-coc-project', title: 'Plan the next release', state: ChatState.NEEDS_YOU, unread: true, minutesAgo: 7,
            pendingQuestion: { id: 'q-release-day', text: 'Which day should the release go out?', options: ['Monday', 'Wednesday', 'Friday'], recommended: 1, allowText: true },
            pendingQuestions: [{ id: 'q-release-day', text: 'Which day should the release go out?', options: ['Monday', 'Wednesday', 'Friday'], recommended: 1, allowText: true }, { id: 'q-release-platforms', text: 'Which platforms should it ship on?', options: ['macOS', 'Windows', 'Linux'], recommended: -1, multiple: true }] }),
        chat({ id: 'chat-coc-ci', kind: ChatKind.THREAD, projectId: 'proj-coc', parentChatId: 'chat-coc-project', title: 'Speed up CI', state: ChatState.REVIEW, minutesAgo: 60,
            // A sandbox on a remote server that did not answer the last listing.
            runLocation: sandboxRunLocation({ serverId: 'server-mac', machine: 'Mac', sandboxId: 'sbxci', branch: 'coc/speed-up-ci', sandboxStatus: 'ready', online: false }),
            pullRequests: [
                { number: 1306, url: 'https://github.com/example/shortcuts/pull/1306', title: 'ci: cache the native build', state: PullRequestState.OPEN, checks: ChecksState.FAILING, repo: 'example/shortcuts', repoId: 'repo-shortcuts' },
                { number: 1300, url: 'https://github.com/example/shortcuts/pull/1300', title: 'ci: split the test jobs', state: PullRequestState.MERGED, repo: 'example/shortcuts', repoId: 'repo-shortcuts' },
            ] }),
        chat({ id: 'chat-coc-old', kind: ChatKind.THREAD, projectId: 'proj-coc', parentChatId: 'chat-coc-project', title: 'Fix the login bug', state: ChatState.DONE, minutesAgo: 600,
            // Its sandbox was closed; the work stays on its branch.
            runLocation: sandboxRunLocation({ machine: MOCK_MACHINE, sandboxId: 'sbxlogin', branch: 'coc/fix-login', sandboxStatus: 'parked' }),
            pullRequests: [{ number: 1290, url: 'https://github.com/example/shortcuts/pull/1290', title: 'Fix the login bug', state: PullRequestState.MERGED, repo: 'example/shortcuts', repoId: 'repo-shortcuts' }] }),
        chat({ id: 'chat-global-1', title: 'Plan a trip to Kyoto', pinned: true, preview: 'Here is a 4-day plan.', minutesAgo: 30 }),
        chat({ id: 'chat-global-2', title: 'Explain Connect RPC', state: ChatState.FAILED, statusLine: 'Usage limit reached', minutesAgo: 240, mode: ChatMode.ASK,
            usageLimit: { resetsAt: at(-90), retryAt: at(-91), message: 'Usage limit reached. It resets in 1h 30m.', attempt: 1 } }),
    ];

    const messages = [
        create(MessageSchema, { id: 'msg-1', chatId: 'chat-coc-project', role: Role.USER, createdAt: at(10),
            parts: [{ id: 'p1', kind: { case: 'text', value: 'Start the iOS work.' } }] }),
        create(MessageSchema, { id: 'msg-2', chatId: 'chat-coc-project', role: Role.ASSISTANT, createdAt: at(9), parts: [
            { id: 'p1', kind: { case: 'toolCall', value: {
                name: 'start_thread', title: 'Move the API to Protobuf', status: ToolCallStatus.SUCCEEDED,
                inputJson: '{"title":"Move the API to Protobuf","prompt":"Define the protos and generate the SDKs."}',
                output: '{"thread":"chat-coc-api"}',
            } } },
            { id: 'p2', kind: { case: 'checklist', value: { title: 'iOS app', items: [
                { text: 'Protos', status: ChecklistItemStatus.DONE },
                { text: 'Live data', status: ChecklistItemStatus.IN_PROGRESS },
                { text: 'App icon', status: ChecklistItemStatus.PENDING },
            ] } } },
            { id: 'p3', kind: { case: 'text', value: 'Started two threads for the iOS app.' } },
        ] }),
        create(MessageSchema, { id: 'msg-2b', chatId: 'chat-coc-project', role: Role.USER, createdAt: at(8),
            relatedChat: { chatId: 'chat-coc-old', title: 'Fix the login bug', role: 'from_thread' },
            parts: [{ id: 'p1', kind: { case: 'text', value: 'The login fix is merged in PR 1290.' } }] }),
        // Compactions: a /compact run is a message of its own; a provider's
        // automatic one is a part inside the turn it happened in.
        create(MessageSchema, { id: 'msg-api-c1', chatId: 'chat-coc-api', role: Role.ASSISTANT, createdAt: at(4), parts: [
            { id: 'compaction', kind: { case: 'compaction', value: { id: 'msg-api-c1', phase: CompactionPhase.DONE, source: CompactionSource.COMMAND,
                messagesRemoved: 42n, tokensRemoved: 61000n, at: at(4), summary: 'Protos for Project, Chat and Provider are done; contract tests next.' } } },
        ] }),
        create(MessageSchema, { id: 'msg-api-c2', chatId: 'chat-coc-api', role: Role.ASSISTANT, createdAt: at(3), parts: [
            { id: 'p1', kind: { case: 'text', value: 'Reading the generated client to check the field names.' } },
            { id: 'compaction-auto-1', kind: { case: 'compaction', value: { id: 'auto-1', phase: CompactionPhase.DONE, source: CompactionSource.PROVIDER,
                trigger: 'threshold', tokensBefore: 182000n, tokensAfter: 41000n, at: at(3) } } },
            { id: 'p2', kind: { case: 'text', value: 'The names match the protos.' } },
        ] }),
        // A thread's latest assistant message carries the provider's own todo
        // list (Claude TodoWrite), so clients can show it as the thread's checklist.
        create(MessageSchema, { id: 'msg-api-1', chatId: 'chat-coc-api', role: Role.ASSISTANT, createdAt: at(2), parts: [
            { id: 'p1', kind: { case: 'toolCall', value: { name: 'TodoWrite', title: 'Update todos', status: ToolCallStatus.SUCCEEDED,
                inputJson: JSON.stringify({ todos: [
                    { content: 'Write the chat protos', activeForm: 'Writing the chat protos', status: 'completed' },
                    { content: 'Run the contract tests', activeForm: 'Running the contract tests', status: 'in_progress' },
                    { content: 'Open the PR', activeForm: 'Opening the PR', status: 'pending' },
                ] }) } } },
            { id: 'p2', kind: { case: 'text', value: 'Protos are written; running the contract tests now.' } },
        ] }),
        create(MessageSchema, { id: 'msg-3', chatId: 'chat-coc-icon', role: Role.ASSISTANT, createdAt: at(5), parts: [
            { id: 'p1', kind: { case: 'question', value: { id: 'q-icon', text: 'Which icon style?', options: ['Monogram', 'Glyph'], recommended: 0, allowText: true } } },
        ] }),
        create(MessageSchema, { id: 'msg-3b', chatId: 'chat-coc-release', role: Role.ASSISTANT, createdAt: at(7), parts: [
            { id: 'p1', kind: { case: 'text', value: 'Two questions before I cut the release.' } },
            { id: 'p2', kind: { case: 'question', value: { id: 'q-release-day', text: 'Which day should the release go out?', options: ['Monday', 'Wednesday', 'Friday'], recommended: 1, allowText: true } } },
            { id: 'p3', kind: { case: 'question', value: { id: 'q-release-platforms', text: 'Which platforms should it ship on?', options: ['macOS', 'Windows', 'Linux'], recommended: -1, multiple: true } } },
        ] }),
        create(MessageSchema, { id: 'msg-4', chatId: 'chat-global-1', role: Role.USER, createdAt: at(31),
            parts: [{ id: 'p1', kind: { case: 'text', value: 'Plan 4 days in Kyoto.' } }] }),
        create(MessageSchema, { id: 'msg-5', chatId: 'chat-global-1', role: Role.ASSISTANT, createdAt: at(30), parts: [
            { id: 'p1', kind: { case: 'text', value: 'Here is a 4-day plan.\n\n**Day 1:** Higashiyama.\n\nThe whole plan: [Kyoto plan](artifact://art-kyoto)' } },
            { id: 'p2', kind: { case: 'artifact', value: { id: 'art-kyoto', title: 'Kyoto plan', mimeType: 'text/html' } } },
        ] }),
    ];

    const providers: MockProvider[] = [
        { id: 'claude', name: 'Claude', available: true, defaultModel: 'sonnet', models: [
            create(ModelSchema, { id: 'sonnet', name: 'Sonnet', defaultEffort: 'medium', efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] }),
            create(ModelSchema, { id: 'opus', name: 'Opus', defaultEffort: 'high', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] }),
        ] },
        { id: 'copilot', name: 'Copilot', available: true, defaultModel: 'gpt-5', models: [create(ModelSchema, { id: 'gpt-5', name: 'GPT-5' })] },
        { id: 'codex', name: 'Codex', available: false, unavailableReason: 'Not signed in', models: [] },
    ];

    const doc = (
        { id, title, ...init }: Omit<MessageInitShape<typeof DocumentInfoSchema>, '$typeName'> & { id: string; title: string },
        content: string, minutesAgo: number,
    ) => ({
        file: create(FileSchema, {
            path: id, name: title, revision: '1', updatedAt: at(minutesAgo),
            document: { kind: DocumentKind.ARTIFACT, format: 'markdown', editable: true, ...init },
        }),
        content,
    });
    const documents = [
        doc({ id: 'doc-plan', title: 'iOS app plan', projectId: 'proj-coc', chatId: 'chat-coc-api' },
            '# iOS app plan\n\n- [x] Mock UI\n- [ ] Live data\n\n| Step | Owner |\n| --- | --- |\n| Protos | cloud |\n', 20),
        doc({ id: 'doc-snippet', title: 'client.swift', projectId: 'proj-coc', chatId: 'chat-coc-api', format: 'code', language: 'swift' },
            'let client = CocClient(baseURL: url)\n', 25),
        doc({ id: 'doc-diagram', title: 'Architecture', projectId: 'proj-coc', format: 'excalidraw', editable: false }, '{"elements":[]}', 90),
        doc({ id: 'doc-kyoto', title: 'Kyoto itinerary', chatId: 'chat-global-1' }, '# Kyoto\n\nDay 1: Fushimi Inari.\n', 30),
        // The HTML artifact msg-5 links as `artifact://art-kyoto`; GetFile takes the bare record id.
        doc({ id: recordDocumentId(MOCK_GLOBAL_WORKSPACE, 'art-kyoto'), title: 'Kyoto plan', chatId: 'chat-global-1', format: 'html' },
            '<!DOCTYPE html>\n<html><body><h1>Kyoto in 4 days</h1><ol><li>Higashiyama</li><li>Arashiyama</li><li>Fushimi Inari</li><li>Nara</li></ol></body></html>\n', 29),
        doc({ id: 'doc-page', title: 'Status page', projectId: 'proj-coc', format: 'html' },
            '<!DOCTYPE html>\n<html><body><h1>CoC status</h1><p>All systems normal.</p></body></html>\n', 40),
        doc({ id: 'doc-logo', title: 'Logo', projectId: 'proj-coc', format: 'svg' },
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#3b82f6"/></svg>\n', 45),
        doc({ id: 'doc-photo', title: 'Screenshot', projectId: 'proj-coc', format: 'image', editable: false },
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 50),
    ];

    const cron = (expression: string, text: string) => ({ kind: { case: 'cron' as const, value: { expression, text, timeZone: 'UTC' } } });
    const prompt = (text: string) => ({ kind: AutomationActionKind.PROMPT, prompt: text, mode: 'autopilot' });
    const automations = [
        create(AutomationSchema, { id: 'auto-standup', name: 'Morning summary', repoId: 'repo-shortcuts', state: AutomationState.ACTIVE, source: AutomationSource.USER,
            triggers: [cron('0 9 * * 1-5', 'At 09:00, Monday through Friday')], action: prompt('Summarize yesterday\'s merged PRs.'), nextRunAt: at(-60), createdAt: at(20000),
            lastRun: { id: 'run-1', status: AutomationRunStatus.SUCCEEDED, trigger: 'cron', startedAt: at(1440), finishedAt: at(1438), chatId: 'chat-coc-old' } }),
        create(AutomationSchema, { id: 'auto-deps', name: 'Update dependencies', repoId: 'repo-ios', state: AutomationState.PAUSED, source: AutomationSource.USER,
            triggers: [cron('0 3 * * 0', 'At 03:00, only on Sunday')], action: prompt('Update Swift packages and open a PR.'), createdAt: at(30000),
            lastRun: { id: 'run-2', status: AutomationRunStatus.FAILED, trigger: 'cron', startedAt: at(10080), finishedAt: at(10075), error: 'Build failed' } }),
        create(AutomationSchema, { id: 'auto-journal', name: 'Daily journal prompt', repoId: 'global-workspace-00', state: AutomationState.ACTIVE, source: AutomationSource.USER,
            triggers: [cron('0 21 * * *', 'At 21:00')], action: prompt('Ask me how my day went.'), nextRunAt: at(-600), createdAt: at(40000) }),
    ];

    for (const message of messages) {addToolMeanings(message.parts);}
    return { projects, repos, runServerIds, chats, messages, providers, documents, automations, defaultProvider: 'claude' };
}
