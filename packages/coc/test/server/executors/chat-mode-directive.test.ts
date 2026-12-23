/**
 * Chat mode directive — the file side kept in coc. The directive text and the
 * injection decision run natively; their golden replay is coc-native's
 * `executor-prompts-boundary.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { loadChatModeInstructions } from '../../../src/server/executors/chat-mode-directive';

describe('loadChatModeInstructions', () => {
    let repoDir: string;

    beforeEach(() => {
        repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mode-instructions-'));
        const instructionDir = path.join(repoDir, '.github', 'coc');
        fs.mkdirSync(instructionDir, { recursive: true });
        fs.writeFileSync(path.join(instructionDir, 'instructions.md'), 'SHARED-INSTRUCTIONS');
        fs.writeFileSync(path.join(instructionDir, 'instructions-ask.md'), 'ASK-ONLY-INSTRUCTIONS');
        fs.writeFileSync(path.join(instructionDir, 'instructions-autopilot.md'), 'AUTOPILOT-ONLY-INSTRUCTIONS');
    });

    afterEach(() => {
        fs.rmSync(repoDir, { recursive: true, force: true });
    });

    it('loads only the mode half — the shared half stays in the system prompt', async () => {
        const ask = await loadChatModeInstructions(repoDir, 'ask');

        expect(ask).toContain('ASK-ONLY-INSTRUCTIONS');
        expect(ask).not.toContain('SHARED-INSTRUCTIONS');
    });

    it('maps ralph to the autopilot instruction file', async () => {
        const ralph = await loadChatModeInstructions(repoDir, 'ralph');

        expect(ralph).toContain('AUTOPILOT-ONLY-INSTRUCTIONS');
    });

    it('returns undefined without a working directory or mode', async () => {
        expect(await loadChatModeInstructions(undefined, 'ask')).toBeUndefined();
        expect(await loadChatModeInstructions(repoDir, undefined)).toBeUndefined();
    });

    it('returns undefined when the repo has no mode instruction file', async () => {
        const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-no-instructions-'));
        try {
            expect(await loadChatModeInstructions(emptyRepo, 'ask')).toBeUndefined();
        } finally {
            fs.rmSync(emptyRepo, { recursive: true, force: true });
        }
    });
});
