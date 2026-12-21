import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { codexTurnInput, planCodexThread } from '../src/index';

describe('Codex thread settings through the addon', () => {
    it('plans defaults with ~/.coc and fixed approvals', () => {
        expect(planCodexThread({ homeDir: '/home/u', platform: 'linux' })).toEqual({
            model: undefined,
            workingDirectory: undefined,
            additionalDirectories: ['/home/u/.coc'],
            modelReasoningEffort: undefined,
            approvalPolicy: 'never',
            sandboxMode: 'danger-full-access',
        });
    });

    it('keeps the caller folders, drops Claude model ids and adds ~/.coc once', () => {
        const plan = planCodexThread({
            model: 'claude-sonnet-4.6',
            reasoningEffort: 'high',
            workingDirectory: '/repo',
            additionalDirectories: ['/extra', '/home/u/.coc'],
            homeDir: '/home/u',
            platform: 'linux',
        });
        expect(plan.model).toBeUndefined();
        expect(plan.modelReasoningEffort).toBe('high');
        expect(plan.workingDirectory).toBe('/repo');
        expect(plan.additionalDirectories).toEqual(['/extra', '/home/u/.coc']);
    });

    it.skipIf(process.platform === 'win32')('adds the real folders behind symlinked skills', () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-opts-')));
        try {
            const skills = path.join(root, 'skills');
            const real = path.join(root, 'real');
            fs.mkdirSync(skills);
            fs.mkdirSync(real);
            fs.symlinkSync(real, path.join(skills, 'linked'));
            fs.mkdirSync(path.join(skills, 'plain'));
            const plan = planCodexThread({ skillDirectories: [skills], homeDir: '/home/u', platform: 'linux' });
            expect(plan.additionalDirectories).toEqual([skills, real, '/home/u/.coc']);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('builds the turn input', () => {
        expect(codexTurnInput('hi', 'rules', ['a.png', 'b.svg', 'c.txt'])).toEqual({
            text: '[System instructions]:\nrules\n\nhi',
            imagePaths: ['a.png'],
        });
        expect(codexTurnInput('hi', undefined, [])).toEqual({ text: 'hi', imagePaths: [] });
    });
});
