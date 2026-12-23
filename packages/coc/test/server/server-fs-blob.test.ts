/**
 * Tests for GET /api/fs/blob — trusted-directory file content endpoint.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ServerFsError } from '@plusplusoneplusplus/coc-native';
import { readTrustedServerFile, type ServerFsOptions } from '../../src/server/workspaces/server-fs';

// ── Helpers ──────────────────────────────────────────────────────────────────

let tmpDir: string;
let cleanupDirs: string[] = [];
let options: ServerFsOptions = {};

function startServer(dataDir?: string, workspaceRoots: string[] = []): void {
    options = {
        dataDir,
        workspaceProvider: {
            getWorkspaces: async () => workspaceRoots.map((rootPath, index) => ({
                id: `repo-${index}`,
                name: path.basename(rootPath),
                rootPath,
            })),
        },
    };
}

/** A trusted read with the old route's `{ status, body }` answer. */
async function read(rawPath: string): Promise<{ status: number; body: any }> {
    try {
        return { status: 200, body: await readTrustedServerFile(rawPath, options) };
    } catch (err) {
        if (!(err instanceof ServerFsError)) {throw err;}
        return { status: err.status, body: { error: err.message } };
    }
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

beforeEach(async () => {
    // Create a temp directory under ~/.copilot for trusted access
    tmpDir = path.join(os.homedir(), '.copilot', '_test_fs_blob_' + Date.now());
    fs.mkdirSync(tmpDir, { recursive: true });
    cleanupDirs = [];
});

afterEach(async () => {
    options = {};
    // Clean up temp files
    if (tmpDir && fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    for (const dir of cleanupDirs) {
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe('readTrustedServerFile (FileService GetFile on the server root)', () => {
    it('returns 404 for a blank path', async () => {
        startServer();
        const { status } = await read('');
        expect(status).toBe(404);
    });

    it('returns 403 for paths outside trusted directories', async () => {
        startServer();
        // Use a directory under the home folder (but not ~/.copilot) so it is
        // genuinely outside all trusted roots, including the OS temp dir.
        const outsideDir = path.join(os.homedir(), '_test_fs_blob_untrusted_' + Date.now());
        fs.mkdirSync(outsideDir, { recursive: true });
        cleanupDirs.push(outsideDir);
        const outsidePath = path.join(outsideDir, 'not-trusted.txt');
        fs.writeFileSync(outsidePath, 'secret');
        const { status, body } = await read(outsidePath);
        expect(status).toBe(403);
        expect(body.error).toContain('outside trusted directories');
    });

    it('accepts paths within the OS temp directory', async () => {
        startServer();
        const filePath = path.join(os.tmpdir(), 'copilot-tool-output-' + Date.now() + '.txt');
        fs.writeFileSync(filePath, 'tool output');
        try {
            const { status, body } = await read(filePath);
            expect(status).toBe(200);
            expect(body.content).toBe('tool output');
            expect(body.encoding).toBe('utf-8');
        } finally {
            fs.unlinkSync(filePath);
        }
    });

    it('returns utf-8 text content for text files within ~/.copilot', async () => {
        startServer();
        const filePath = path.join(tmpDir, 'hello.md');
        fs.writeFileSync(filePath, '# Hello World');

        const { status, body } = await read(filePath);
        expect(status).toBe(200);
        expect(body.content).toBe('# Hello World');
        expect(body.encoding).toBe('utf-8');
        expect(body.mimeType).toBe('text/markdown');
    });

    it('returns base64 content for binary files', async () => {
        startServer();
        const filePath = path.join(tmpDir, 'image.png');
        // Write a buffer with null bytes to trigger binary detection
        const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00]);
        fs.writeFileSync(filePath, buf);

        const { status, body } = await read(filePath);
        expect(status).toBe(200);
        expect(body.encoding).toBe('base64');
        expect(body.mimeType).toBe('image/png');
    });

    it('returns 404 for non-existent files within trusted directory', async () => {
        startServer();
        const filePath = path.join(tmpDir, 'does-not-exist.txt');
        const { status } = await read(filePath);
        expect(status).toBe(404);
    });

    it('returns 404 for directories', async () => {
        startServer();
        const { status } = await read(tmpDir);
        expect(status).toBe(404);
    });

    it('accepts paths within dataDir', async () => {
        const dataDirTmp = path.join(os.tmpdir(), '_test_datadir_' + Date.now());
        fs.mkdirSync(dataDirTmp, { recursive: true });
        const filePath = path.join(dataDirTmp, 'config.yaml');
        fs.writeFileSync(filePath, 'key: value');

        try {
            startServer(dataDirTmp);
            const { status, body } = await read(filePath);
            expect(status).toBe(200);
            expect(body.content).toBe('key: value');
            expect(body.encoding).toBe('utf-8');
        } finally {
            fs.rmSync(dataDirTmp, { recursive: true, force: true });
        }
    });

    it('accepts absolute paths within registered workspaces', async () => {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), '_test_fs_blob_repo_'));
        cleanupDirs.push(repoDir);
        const filePath = path.join(repoDir, 'plans', 'goal.md');
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, '## Goal\nAllow repo files');

        startServer(undefined, [repoDir]);

        const { status, body } = await read(filePath);

        expect(status).toBe(200);
        expect(body.content).toBe('## Goal\nAllow repo files');
        expect(body.encoding).toBe('utf-8');
        expect(body.mimeType).toBe('text/markdown');
    });

    it('rejects sibling paths outside registered workspaces', async () => {
        // Place the workspace under the home folder (not the OS temp dir, which
        // is now trusted) so the sibling is genuinely outside all trusted roots.
        const parentDir = fs.mkdtempSync(path.join(os.homedir(), '_test_fs_blob_parent_'));
        cleanupDirs.push(parentDir);
        const repoDir = path.join(parentDir, 'repo');
        const siblingDir = path.join(parentDir, 'repo-sibling');
        fs.mkdirSync(repoDir, { recursive: true });
        fs.mkdirSync(siblingDir, { recursive: true });
        const filePath = path.join(siblingDir, 'secret.md');
        fs.writeFileSync(filePath, 'not in repo');

        startServer(undefined, [repoDir]);

        const { status, body } = await read(filePath);

        expect(status).toBe(403);
        expect(body.error).toContain('outside trusted directories');
    });

    it('expands tilde in paths', async () => {
        startServer();
        const filePath = path.join(tmpDir, 'tilde-test.txt');
        fs.writeFileSync(filePath, 'tilde works');

        const tildePath = filePath.replace(os.homedir(), '~');
        const { status, body } = await read(tildePath);
        expect(status).toBe(200);
        expect(body.content).toBe('tilde works');
    });

    it('detects correct mime types', async () => {
        startServer();
        const cases = [
            { ext: '.ts', expected: 'application/typescript' },
            { ext: '.json', expected: 'application/json' },
            { ext: '.css', expected: 'text/css' },
            { ext: '.txt', expected: 'text/plain' },
        ];

        for (const { ext, expected } of cases) {
            const filePath = path.join(tmpDir, `test${ext}`);
            fs.writeFileSync(filePath, 'content');
            const { body } = await read(filePath);
            expect(body.mimeType).toBe(expected);
        }
    });
});
