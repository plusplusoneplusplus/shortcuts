import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    readTeamsChannelBinding, saveTeamsChannelBinding, TeamsChannelBindingError, type TeamsChannelChat, type TeamsChannelIdentity,
} from '@plusplusoneplusplus/coc-native';
import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { normalizeChatMode } from '../tasks/task-types';

export const TEAMS_CHANNEL_BINDINGS_FILE = 'teams-channel-bindings.json';

export interface TeamsChannelBinding extends TeamsChannelIdentity, TeamsChannelChat {}

export class TeamsChannelBindings {
    private readonly file: string;
    private tail: Promise<void> = Promise.resolve();

    constructor(dataDir: string, private readonly store: Pick<ProcessStore, 'getWorkspaces' | 'getProcess'>) {
        this.file = path.join(dataDir, TEAMS_CHANNEL_BINDINGS_FILE);
    }

    async exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.tail;
        let release!: () => void;
        this.tail = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    lookup(identity: TeamsChannelIdentity): TeamsChannelBinding | null {
        const chat = readTeamsChannelBinding(this.file, identity);
        return chat && { ...identity, ...chat };
    }

    async resolve(identity: TeamsChannelIdentity): Promise<{ binding: TeamsChannelBinding; process: AIProcess } | null> {
        const binding = this.lookup(identity);
        if (!binding) return null;
        return { binding, process: await this.validate(binding.workspaceId, binding.processId) };
    }

    async bind(identity: TeamsChannelIdentity, workspaceId: string, processId: string, isCurrent?: () => boolean): Promise<TeamsChannelBinding> {
        if (!identity.accountKey || !identity.teamId || !identity.channelId) {
            throw new TeamsChannelBindingError();
        }
        await this.validate(workspaceId, processId);
        if (isCurrent && !isCurrent()) throw new TeamsChannelBindingError();
        const binding = { ...identity, workspaceId, processId };
        saveTeamsChannelBinding(this.file, identity, { workspaceId, processId });
        return binding;
    }

    private async validate(workspaceId: string, processId: string): Promise<AIProcess> {
        const workspace = (await this.store.getWorkspaces()).find(ws => ws.id === workspaceId);
        if (!workspaceId || !processId || !workspace || (workspace.virtual && !isRepoGroupWorkspaceId(workspaceId))
            || !path.isAbsolute(workspace.rootPath)) {
            throw new TeamsChannelBindingError();
        }
        try {
            if (!(await fs.promises.stat(workspace.rootPath)).isDirectory()) throw new Error('Not a directory');
        } catch {
            throw new TeamsChannelBindingError();
        }
        const process = await this.store.getProcess(processId, workspaceId);
        if (!process || process.id !== processId || process.type !== 'chat'
            || process.metadata?.workspaceId !== workspaceId
            || normalizeChatMode(process.metadata?.mode) !== 'ask'
            || ['failed', 'cancelled'].includes(process.status)) {
            throw new TeamsChannelBindingError();
        }
        return process;
    }
}
