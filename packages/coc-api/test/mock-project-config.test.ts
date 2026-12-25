import { create } from '@bufbuild/protobuf';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { expect, it } from 'vitest';
import { ProjectConfigNoteKind, ProjectSchema, ProjectService, type Project } from '../src';
import { createMockProjectConfig } from '../src/mock/mock-project-config';

it('moves settings through a file, and saves nothing for a preview', async () => {
    const projects: Project[] = [create(ProjectSchema, {
        id: 'a', name: 'Shop', instructions: 'Be brief',
        repos: [{ id: 'r', name: 'app', remoteUrl: 'https://github.com/acme/app' }, { id: 'f', name: 'Notes', rootPath: '/srv/notes' }],
        sandboxSetup: { r: { command: 'npm ci' } },
    })];
    const client = createClient(ProjectService, createRouterTransport(router => {
        router.service(ProjectService, createMockProjectConfig(
            id => projects.find(p => p.id === id)!,
            name => projects[projects.push(create(ProjectSchema, { id: 'new', name })) - 1],
            project => project,
        ));
    }));
    const file = await client.exportProject({ projectId: 'a' });
    expect(file.fileName).toBe('Shop.project.json');
    expect(file.json).not.toContain('/srv');
    expect(file.notes).toMatchObject([{ kind: ProjectConfigNoteKind.FOLDER, name: 'Notes' }]);

    const preview = await client.importProject({ json: file.json, validateOnly: true });
    expect(preview.project).toBeUndefined();
    expect(preview.changes.map(c => c.item || c.setting)).toEqual(['name', 'instructions', 'https://github.com/acme/app']);
    expect(preview.setupCommands).toMatchObject([{ command: 'npm ci' }]);
    expect(projects).toHaveLength(1);

    expect((await client.importProject({ json: file.json })).project).toMatchObject({ id: 'new', instructions: 'Be brief' });
    await expect(client.importProject({ json: '{ "colour": 1 }' })).rejects.toMatchObject({ code: Code.InvalidArgument });
});
