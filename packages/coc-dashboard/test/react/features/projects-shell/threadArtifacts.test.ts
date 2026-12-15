/**
 * The sandbox threads' artifacts the project's Artifacts strip and the Artifacts page list.
 */

import { describe, it, expect } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { FileSchema, SandboxThreadSchema, parseDocumentId } from '@plusplusoneplusplus/coc-api';
import { mergeThreadArtifacts, sandboxThreadArtifacts, unreadableSandboxHosts } from '../../../../src/react/features/projects-shell/threadArtifacts';
import type { ShellProject } from '../../../../src/react/features/projects-shell/projectsModel';

const at = (iso: string) => timestampFromDate(new Date(iso));
const project: ShellProject = { selectionId: 'group-a', workspaceId: 'group-a', name: 'Shop', kind: 'group' };
const thread = (init: Record<string, unknown>) => create(SandboxThreadSchema, { id: 'l1', serverId: 'local', workspaceId: 'sandbox-s1', chatId: 'c1', title: 'Fix it', online: true, ...init } as never);

describe('thread artifacts', () => {
    it('reads each thread artifact from its sandbox workspace, local or on the thread\'s server', () => {
        const local = thread({ artifacts: [{ id: 'a1', title: 'Plan', kind: 'markdown', updatedAt: at('2026-01-02T00:00:00Z') }] });
        const arm = thread({ id: 'l2', serverId: 'arm', serverLabel: 'ubuntu-arm', baseUrl: 'http://arm:4000', workspaceId: 'sandbox-s2', artifacts: [{ id: 'a2', title: 'Shot', kind: 'image' }] });
        const [one, two] = sandboxThreadArtifacts(project, [local, arm]);
        expect(parseDocumentId(one.file.path)).toMatchObject({ workspaceId: 'sandbox-s1', artifactId: 'a1' });
        expect(one.source).toEqual({ workspaceId: 'sandbox-s1' });
        expect(one.thread).toEqual({ title: 'Fix it', hash: '#repos/group-a/remote-chats/l1' });
        expect(two.source).toEqual({ workspaceId: 'sandbox-s2', baseUrl: 'http://arm:4000', selectionId: 'remote:arm:sandbox-s2' });
        expect(two.serverLabel).toBe('ubuntu-arm');
    });

    it('skips a thread on a server that cannot be read and names that server', () => {
        const down = thread({ serverId: 'arm', serverLabel: 'ubuntu-arm', online: false, artifacts: [{ id: 'a', title: 'T', kind: 'markdown' }] });
        expect(sandboxThreadArtifacts(project, [down])).toEqual([]);
        expect(unreadableSandboxHosts([down, thread({})])).toEqual(['ubuntu-arm']);
    });

    it('merges with the project\'s own artifacts newest first', () => {
        const own = [create(FileSchema, { path: 'own', updatedAt: at('2026-01-03T00:00:00Z') })];
        const threads = sandboxThreadArtifacts(project, [thread({ artifacts: [
            { id: 'new', title: 'New', kind: 'markdown', updatedAt: at('2026-01-04T00:00:00Z') },
            { id: 'old', title: 'Old', kind: 'markdown', updatedAt: at('2026-01-01T00:00:00Z') },
        ] })]);
        expect(mergeThreadArtifacts(own, threads).map(f => f.name || f.path)).toEqual(['New', 'own', 'Old']);
        expect(mergeThreadArtifacts(own, [])).toBe(own);
    });
});
