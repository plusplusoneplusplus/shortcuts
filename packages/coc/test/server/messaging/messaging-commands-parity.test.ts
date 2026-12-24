/**
 * A command typed in a chat app must get the same reply whichever process
 * answers it. `rust/server/tests/fixtures/messaging-commands.json` in
 * coc-native is a script of commands with their replies and what they chose;
 * this runs it on Node's functions, and coc-server's
 * `tests/messaging_commands.rs` runs it on coc-server's.
 * `COC_RECORD_COMMANDS=1` writes the outcomes from here.
 */
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { expect, it, vi } from 'vitest';
import { buildRemoteCloneKey, escapeTeamsMarkdown, parseMessagingCommand, teamsCodeSpan } from '@plusplusoneplusplus/coc-native';
import { APIError } from '../../../src/server/errors';
import { LocalTopicMemory } from '../../../src/server/messaging/local-topics';
import { handleMessagingCommand, type MessagingCommandContext } from '../../../src/server/messaging/messaging-commands';
import { RemoteRefMemory } from '../../../src/server/messaging/remote-browse';
import { RemoteServerOfflineError } from '../../../src/server/servers/workspace-directory';

const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const FILE = path.resolve(path.dirname(nativeEntry), '..', '..', 'rust', 'server', 'tests', 'fixtures', 'messaging-commands.json');
const RECORD = process.env.COC_RECORD_COMMANDS === '1';

const TEAMS = { platform: 'teams' as const, strong: (text: string) => `**${escapeTeamsMarkdown(text)}**`, code: teamsCodeSpan, escape: escapeTeamsMarkdown };
const STYLES = {
    teams: { ...TEAMS, helpFormat: TEAMS },
    whatsapp: { platform: 'whatsapp' as const, helpFormat: { strong: (text: string) => `*${text}*`, platform: 'whatsapp' as const } },
};
const REFUSED = { busy: 409, unsupported: 422, noSession: 400, broken: 500 } as const;

it('answers one script of commands as coc-server does', async () => {
    const script: { now: number; steps: any[] } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    let world: any = {}, compacted: unknown;
    const chosen: { repo: string | null; topics: Record<string, string | null> } = { repo: null, topics: {} };
    const [localTopics, remoteRefs] = [new LocalTopicMemory(), new RemoteRefMemory()];
    const context = (step: any): MessagingCommandContext => ({
        ...STYLES[step.app as keyof typeof STYLES],
        store: {
            getWorkspaces: async () => world.workspaces,
            getProcess: async (id: string) => world.chats.find((chat: any) => chat.id === id),
            getAllProcesses: async ({ offset, limit }: any) => world.chats.slice(offset, offset + limit),
        } as never,
        topicQueue: { getAll: () => world.tasks },
        now: () => script.now,
        localTopics: localTopics.slot(step.chat),
        remoteRefs: remoteRefs.slot(step.chat),
        getQuota: async () => {
            if (!world.quota) {throw new Error('unreadable');}
            return { lastUpdated: '', providers: world.quota.map(({ id, failed, windows }: any) => ({
                id, error: failed ? 'secret detail' : undefined,
                quotaTypes: windows.map(({ kind, unlimited, remaining, resetDate }: any) => ({
                    type: kind, isUnlimitedEntitlement: unlimited, remainingPercentage: remaining, resetDate })),
            })) } as never;
        },
        remotes: {
            list: async () => {
                if (!world.remotes) {throw new Error('unreadable');}
                return {
                    servers: [{ server: 'local', serverKind: 'local', online: true },
                        ...world.remotes.servers.map(({ id, name, kind, online }: any) => ({ serverId: id, server: name, serverKind: kind, online }))],
                    entries: world.remotes.repos.map(({ serverId, workspaceId, name, online }: any) => ({
                        id: buildRemoteCloneKey(serverId, workspaceId), type: 'repo', name, online })),
                } as never;
            },
            listRemoteChats: async (serverId, workspaceId) => {
                const chats = world.remoteChats[`${serverId}/${workspaceId}`];
                if (chats === 'offline') {throw new RemoteServerOfflineError(serverId, 'http://private');}
                if (!chats) {throw new Error('http://private');}
                return chats;
            },
        },
        compactTarget: () => step.target ? { processId: step.target.chat, workspaceId: step.target.workspace } : undefined,
        compactOrigin: step.origin,
        compact: async (chat, instructions, origin) => {
            compacted = { chat: chat.id, instructions: instructions ?? '', origin: origin ?? null };
            const { refused, queued, before, after } = world.compact;
            if (refused) {throw new APIError(REFUSED[refused as keyof typeof REFUSED], 'secret detail');}
            return { result: { state: queued }, taskId: queued && 'task', tokensBefore: before, tokensAfter: after } as never;
        },
        selection: {
            repoId: () => chosen.repo,
            selectRepo: id => { chosen.repo = id; },
            topicId: id => chosen.topics[id],
            selectTopic: (id, chat) => { chosen.topics[id] = chat; },
        },
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
        for (const entry of script.steps) {
            const { step } = entry;
            if (step.world) {
                world = { ...world, ...step.world };
                continue;
            }
            compacted = null;
            const command = parseMessagingCommand(step.say, step.app);
            const reply = await handleMessagingCommand(command as never, context(step));
            const outcome = structuredClone({ reply, chosen, compacted });
            if (RECORD) {entry.outcome = outcome;} else {expect(outcome, step.say).toEqual(entry.outcome);}
        }
        if (RECORD) {
            fs.writeFileSync(FILE, `{"now": ${script.now}, "steps": [\n${script.steps.map(s => `  ${JSON.stringify(s)}`).join(',\n')}\n]}\n`);
        }
    } finally {
        error.mockRestore();
    }
});
