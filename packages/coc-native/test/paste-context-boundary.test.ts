/**
 * Large-prompt externalization (forge's former paste-context-manager) through
 * the TypeScript wrapper. Every expectation here also held for the TypeScript
 * implementation it replaced.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cleanupAllStalePasteFiles, pasteThreshold, rewriteLargePrompt } from '../src/forge-utils';

const THRESHOLD = 16_384;
const WS = 'test-ws-001';

let dataDir: string;

beforeEach(() => {
    dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paste-ctx-test-')));
    fs.mkdirSync(path.join(dataDir, 'repos', WS), { recursive: true });
});

afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

function reference(filePath: string, count: number, question?: string): string {
    const text = `The user provided a large text content (approximately ${count} characters).\n`
        + `It has been saved to: ${filePath}\n`
        + 'Read the file to examine its contents. Focus on the parts relevant to the user\'s question.';
    return question ? `${question}\n\n${text}` : text;
}

function pasteDir(ws = WS): string {
    return path.join(dataDir, 'repos', ws, 'paste-context');
}

function age(filePath: string, ms: number): void {
    const then = new Date(Date.now() - ms);
    fs.utimesSync(filePath, then, then);
}

async function rewrite(prompt: string, ws = WS) {
    const result = await rewriteLargePrompt(prompt, dataDir, ws);
    expect(result).toBeDefined();
    return result!;
}

describe('pasteThreshold', () => {
    it('is 16384', () => {
        expect(pasteThreshold()).toBe(THRESHOLD);
    });
});

describe('rewriteLargePrompt', () => {
    it('leaves prompts up to the threshold alone and writes nothing', async () => {
        expect(await rewriteLargePrompt('short prompt', dataDir, WS)).toBeUndefined();
        expect(await rewriteLargePrompt('x'.repeat(THRESHOLD), dataDir, WS)).toBeUndefined();
        expect(fs.existsSync(pasteDir())).toBe(false);
    });

    it('moves the whole prompt to <8 hex>.txt and references it', async () => {
        const prompt = 'x'.repeat(THRESHOLD + 1);
        const result = await rewrite(prompt);
        const name = path.basename(result.filePath);
        expect(name).toMatch(/^[0-9a-f]{8}\.txt$/);
        expect(result.filePath).toBe(path.join(pasteDir(), name));
        expect(fs.readFileSync(result.filePath, 'utf-8')).toBe(prompt);
        expect(result.rewrittenPrompt).toBe(reference(result.filePath, THRESHOLD + 1));
        expect(result.rewrittenPrompt.length).toBeLessThan(prompt.length);
    });

    it('keeps a short leading question and saves only the paste', async () => {
        const question = 'What is wrong here?';
        const paste = 'y'.repeat(THRESHOLD + 100);
        const result = await rewrite(`  ${question}  \n \n\n${paste}\n`);
        expect(fs.readFileSync(result.filePath, 'utf-8')).toBe(paste);
        expect(result.rewrittenPrompt).toBe(reference(result.filePath, paste.length, question));
    });

    it('does not split off a question longer than 500 characters', async () => {
        const prompt = `${'q'.repeat(501)}\n\n${'y'.repeat(THRESHOLD + 1)}`;
        const result = await rewrite(prompt);
        expect(fs.readFileSync(result.filePath, 'utf-8')).toBe(prompt);
        expect(result.rewrittenPrompt).toBe(reference(result.filePath, prompt.length));
    });

    it('does not split when the rest is under the threshold', async () => {
        const prompt = `Why?\n\n${'y'.repeat(THRESHOLD - 1)}`;
        const result = await rewrite(prompt);
        expect(fs.readFileSync(result.filePath, 'utf-8')).toBe(prompt);
    });

    it('counts UTF-16 units and writes UTF-8', async () => {
        const prompt = '😀'.repeat(THRESHOLD / 2) + 'é';
        const result = await rewrite(prompt);
        expect(fs.readFileSync(result.filePath, 'utf-8')).toBe(prompt);
        expect(result.rewrittenPrompt).toBe(reference(result.filePath, THRESHOLD + 1));
    });

    it.each([
        ['{"a": [' + '1,'.repeat(THRESHOLD) + '1]}', '.json'],
        ['[' + '"x",'.repeat(THRESHOLD) + '"y"', '.json'],
        ['# Title\n' + 'body '.repeat(THRESHOLD), '.md'],
        ['# Title\n\n' + 'body '.repeat(THRESHOLD), '.txt'], // the heading is split off as the question
        ['log\n```\n' + 'line\n'.repeat(THRESHOLD), '.md'],
        ['plain '.repeat(THRESHOLD), '.txt'],
    ])('names the file by its content (%#)', async (prompt, ext) => {
        const result = await rewrite(prompt);
        expect(path.extname(result.filePath)).toBe(ext);
    });

    it('creates the workspace directories when missing', async () => {
        const result = await rewrite('z'.repeat(THRESHOLD + 1), 'brand-new-ws');
        expect(path.dirname(result.filePath)).toBe(pasteDir('brand-new-ws'));
    });

    it('cleanup deletes the file and is safe to repeat', async () => {
        const result = await rewrite('z'.repeat(THRESHOLD + 1));
        expect(fs.existsSync(result.filePath)).toBe(true);
        result.cleanup();
        expect(fs.existsSync(result.filePath)).toBe(false);
        result.cleanup();
    });

    it('rejects with the Node-style mkdir error when the directory cannot be made', async () => {
        if (process.platform === 'win32') return; // Windows reports a different error code here.
        const blocked = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paste-ctx-blocked-')));
        try {
            fs.writeFileSync(path.join(blocked, 'repos'), 'not a directory');
            await expect(rewriteLargePrompt('x'.repeat(THRESHOLD + 1), blocked, 'ws')).rejects.toThrow(
                `ENOTDIR: not a directory, mkdir '${path.join(blocked, 'repos', 'ws', 'paste-context')}'`);
        } finally {
            fs.rmSync(blocked, { recursive: true, force: true });
        }
    });
});

describe('cleanupAllStalePasteFiles', () => {
    it('deletes files older than an hour across workspaces and keeps fresh ones', async () => {
        const old1 = await rewrite('a'.repeat(THRESHOLD + 1));
        const old2 = await rewrite('b'.repeat(THRESHOLD + 1), 'test-ws-002');
        const fresh = await rewrite('c'.repeat(THRESHOLD + 1));
        age(old1.filePath, 2 * 3_600_000);
        age(old2.filePath, 2 * 3_600_000);
        age(fresh.filePath, 3_000_000);

        expect(await cleanupAllStalePasteFiles(dataDir)).toBe(2);
        expect(fs.existsSync(old1.filePath)).toBe(false);
        expect(fs.existsSync(old2.filePath)).toBe(false);
        expect(fs.existsSync(fresh.filePath)).toBe(true);
    });

    it('respects a custom max age', async () => {
        const result = await rewrite('d'.repeat(THRESHOLD + 1));
        age(result.filePath, 5_000);
        expect(await cleanupAllStalePasteFiles(dataDir, 3_600_000)).toBe(0);
        expect(await cleanupAllStalePasteFiles(dataDir, 1_000)).toBe(1);
    });

    it('skips directories inside paste-context and files directly under repos', async () => {
        fs.mkdirSync(path.join(pasteDir(), 'nested'), { recursive: true });
        age(path.join(pasteDir(), 'nested'), 2 * 3_600_000);
        fs.writeFileSync(path.join(dataDir, 'repos', 'not-a-dir.txt'), 'junk');
        age(path.join(dataDir, 'repos', 'not-a-dir.txt'), 2 * 3_600_000);
        expect(await cleanupAllStalePasteFiles(dataDir)).toBe(0);
        expect(fs.existsSync(path.join(pasteDir(), 'nested'))).toBe(true);
    });

    it('returns 0 without a repos directory or without paste directories', async () => {
        expect(await cleanupAllStalePasteFiles(path.join(dataDir, 'missing'))).toBe(0);
        expect(await cleanupAllStalePasteFiles(dataDir)).toBe(0);
    });
});
