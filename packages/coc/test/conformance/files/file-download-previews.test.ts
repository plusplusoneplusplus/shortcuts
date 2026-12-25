import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import type { Client } from '@connectrpc/connect';
import { ProjectService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { filePreviewRequest, isFilePreviewUrl } from '../../helpers/file-preview-rpc-request';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

const TEMP_ROOTS = [...new Set([os.tmpdir(), ...(process.platform === 'darwin' ? ['/tmp', '/private/tmp'] : [])])];

describe.skipIf(rustFrontUnavailable())('files before a download: previews and what a path names', () => {
    let fixtureDir: string;
    let dataDir: string;
    let projects: Client<typeof ProjectService>;
    let workspace: { id: string; name: string; rootPath: string };
    const register = (repo: typeof workspace) => projects.createRepo(repo);
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let baseUrl: string;

    beforeEach(async () => {
        fixtureDir = path.resolve(`.file-download-test-${randomUUID()}`);
        dataDir = path.join(fixtureDir, 'data');
        workspace = { id: 'download-repo', name: 'Download repo', rootPath: path.join(fixtureDir, 'repo') };
        fs.mkdirSync(workspace.rootPath, { recursive: true });
        fs.mkdirSync(dataDir, { recursive: true });
        server = await startFilesServer(dataDir);
        baseUrl = server.url;
        projects = createCocClient(ProjectService, createCocTransport({ baseUrl }));
        await register(workspace);
    });

    afterEach(async () => {
        await server.close();
        fs.rmSync(fixtureDir, { recursive: true, force: true });
    });

    async function request(filePath?: string, workspaceId = workspace.id, download = 'true', resolve = false) {
        const query = new URLSearchParams({ download });
        if (resolve) query.set('resolve', 'true');
        if (filePath !== undefined) query.set('path', filePath);
        const url = `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/files/preview?${query}`;
        if (isFilePreviewUrl(url)) {
            const r = await filePreviewRequest(url);
            return { status: r.status, headers: new Headers({ 'content-type': 'application/json' }), body: Buffer.from(r.body) };
        }
        const raw = new URLSearchParams({ root: 'repo', id: workspaceId });
        if (download === 'true') raw.set('download', '1');
        if (filePath !== undefined) raw.set('path', filePath);
        const response = await fetch(`${baseUrl}/api/raw?${raw}`);
        return {
            status: response.status,
            headers: response.headers,
            body: Buffer.from(await response.arrayBuffer()),
        };
    }

    function writeFile(filePath: string, content: Buffer | string): string {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
        return filePath;
    }

    it.each(TEMP_ROOTS)(
        'previews, resolves and downloads artifacts in the temporary root %s',
        async tempRoot => {
            const directory = fs.mkdtempSync(path.join(tempRoot, 'coc-preview-'));
            try {
                const content = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
                const file = writeFile(path.join(directory, 'toolbar.png'), content);
                const preview = await request(file, workspace.id, 'false');
                expect(preview.status).toBe(200);
                expect(JSON.parse(preview.body.toString())).toMatchObject({
                    type: 'image', mimeType: 'image/png', content: content.toString('base64'),
                    resolvedWorkspaceId: workspace.id,
                });
                const listing = await request(directory, workspace.id, 'false');
                expect(listing.status).toBe(200);
                expect(JSON.parse(listing.body.toString())).toMatchObject({
                    type: 'directory', entries: [{ name: 'toolbar.png', isDirectory: false }],
                });
                const metadata = await request(file, workspace.id, 'false', true);
                expect(metadata.status).toBe(200);
                expect(JSON.parse(metadata.body.toString())).toMatchObject({ type: 'file', size: content.length });
                const download = await request(file);
                expect(download.status).toBe(200);
                expect(download.body).toEqual(content);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        },
    );

    it.each(TEMP_ROOTS)('rejects symlinks escaping %s in every read mode', async tempRoot => {
        const directory = fs.mkdtempSync(path.join(tempRoot, 'coc-preview-escape-'));
        try {
            const outside = path.join(fixtureDir, 'outside');
            writeFile(path.join(outside, 'secret.txt'), 'private');
            fs.symlinkSync(outside, path.join(directory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
            const file = path.join(directory, 'escape', 'secret.txt');
            for (const [download, resolve] of [['false', false], ['false', true], ['true', false]] as const) {
                expect((await request(file, workspace.id, download, resolve)).status).toBe(403);
            }
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('retains preview behavior unless download=true', async () => {
        writeFile(path.join(workspace.rootPath, 'readme.txt'), 'hello\n');
        for (const flag of ['', 'false', '1']) {
            const response = await request('readme.txt', workspace.id, flag);
            expect(response.status).toBe(200);
            expect(JSON.parse(response.body.toString())).toMatchObject({
                type: 'file', resolvedWorkspaceId: workspace.id, lines: ['hello'],
            });
            expect(response.headers.get('content-disposition')).toBeNull();
        }
        writeFile(path.join(workspace.rootPath, 'document.pdf'), '%PDF');
        expect((await request('document.pdf', workspace.id, 'false')).status).toBe(400);
    });

    it.each(['document.pdf'])(
        'resolves %s metadata',
        async fileName => {
            const content = Buffer.from([0, 255, 128, 10]);
            const filePath = writeFile(path.join(workspace.rootPath, fileName), content);
            const response = await request(fileName, workspace.id, 'false', true);
            expect(response.status).toBe(200);
            expect(JSON.parse(response.body.toString())).toEqual({
                type: 'file',
                path: filePath,
                resolvedWorkspaceId: workspace.id,
                fileName,
                size: content.length,
            });
            expect(response.headers.get('content-disposition')).toBeNull();
        },
    );

    it('resolves directory metadata', async () => {
        const directory = path.join(workspace.rootPath, 'directory');
        writeFile(path.join(directory, 'child.txt'), 'content');
        const response = await request('directory', workspace.id, 'false', true);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body.toString())).toEqual({
            type: 'directory',
            path: directory,
            resolvedWorkspaceId: workspace.id,
            fileName: 'directory',
            size: fs.statSync(directory).size,
        });
    });

    it('returns metadata when both resolve and download are requested', async () => {
        writeFile(path.join(workspace.rootPath, 'document.pdf'), '%PDF');
        const response = await request('document.pdf', workspace.id, 'true', true);
        expect(response.status).toBe(200);
        expect(JSON.parse(response.body.toString())).toMatchObject({ type: 'file', fileName: 'document.pdf', size: 4 });
        expect(response.headers.get('content-disposition')).toBeNull();
    });

    async function groupFixture() {
        const member = { id: 'second-repo', name: 'Second repo', rootPath: path.join(fixtureDir, 'second-repo') };
        fs.mkdirSync(member.rootPath, { recursive: true });
        await register(member);
        const group = (await projects.createProject({ name: 'Download group', repoIds: [workspace.id, member.id] })).project!;
        return { member, group };
    }

    it('preflights group files and directories with their resolved member owner', async () => {
        const { member, group } = await groupFixture();
        writeFile(path.join(workspace.rootPath, 'shared.pdf'), 'first');
        const secondFile = writeFile(path.join(member.rootPath, 'shared.pdf'), 'second');
        const directory = path.join(member.rootPath, 'only-second');
        writeFile(path.join(directory, 'archive.zip'), 'archive');
        for (const [requestedPath, expectedPath, owner, type] of [
            ['shared.pdf', path.join(workspace.rootPath, 'shared.pdf'), workspace.id, 'file'],
            [secondFile, secondFile, member.id, 'file'],
            ['only-second/archive.zip', path.join(directory, 'archive.zip'), member.id, 'file'],
            ['only-second', directory, member.id, 'directory'],
        ]) {
            const response = await request(requestedPath, group.id, 'false', true);
            expect(response.status).toBe(200);
            expect(JSON.parse(response.body.toString())).toEqual({
                type,
                path: expectedPath,
                resolvedWorkspaceId: owner,
                fileName: path.basename(expectedPath),
                size: fs.statSync(expectedPath).size,
            });
        }
        expect((await request('missing.pdf', group.id, 'false', true)).status).toBe(404);
        expect((await request('../outside.pdf', group.id, 'false', true)).status).toBe(403);
    });

    it('applies download authorization and invalid-path checks to metadata preflight', async () => {
        const { member, group } = await groupFixture();
        const outside = path.join(fixtureDir, 'outside');
        writeFile(path.join(outside, 'secret.pdf'), 'not authorized');
        for (const root of [workspace.rootPath, member.rootPath, dataDir]) {
            fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
        }
        expect((await request(undefined, workspace.id, 'false', true)).status).toBe(400);
        expect((await request('\0', workspace.id, 'false', true)).status).toBe(400);
        expect((await request('missing.pdf', workspace.id, 'false', true)).status).toBe(404);
        expect((await request('escape/secret.pdf', workspace.id, 'false', true)).status).toBe(403);
        expect((await request(path.join(member.rootPath, 'escape'), group.id, 'false', true)).status).toBe(403);
        expect((await request(path.join(dataDir, 'escape', 'secret.pdf'), workspace.id, 'false', true)).status).toBe(403);
        expect((await request(path.join(outside, 'secret.pdf'), workspace.id, 'false', true)).status).toBe(403);
        expect((await request('secret.pdf', 'unknown-workspace', 'false', true)).status).toBe(404);
    });

});
