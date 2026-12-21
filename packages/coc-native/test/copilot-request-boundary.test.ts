import { describe, expect, it } from 'vitest';
import { copilotCompactContextUsage, createCopilotModelFallback, loadNativeCopilotRequest, normalizeCopilotAccountQuota } from '../src';

const base = {
    hasModel: false,
    hasReasoningEffort: false,
    streaming: false,
    hasChunkCallback: false,
    hasPluginDirectories: false,
    loadDefaultMcp: true,
    hasExplicitMcp: false,
    cocHome: '/home/u/.coc',
    tempDir: '/tmp',
    platform: 'linux',
};

describe('Copilot request capability', () => {
    const native = loadNativeCopilotRequest();

    it('plans a bare session', () => {
        const plan = native.copilotPlanSession(base);
        expect(plan.setModelAfterCreate).toBe(false);
        expect(plan.streaming).toBe(false);
        expect(plan.instructionDirectories).toBeUndefined();
        expect(plan.allowPaths).toEqual([]);
        expect(plan.sandbox).toBeUndefined();
        expect(plan.isolatePlugins).toBe(false);
        expect(plan.loadMcp).toBe(true);
    });

    it('plans directories, the read-only sandbox and model after create', () => {
        const plan = native.copilotPlanSession({
            ...base,
            hasModel: true,
            hasReasoningEffort: true,
            hasChunkCallback: true,
            additionalDirectories: ['/a', '/b'],
            readOnlyDirectories: ['/b', '/r'],
            hasPluginDirectories: true,
            loadDefaultMcp: false,
        });
        expect(plan.setModelAfterCreate).toBe(true);
        expect(plan.streaming).toBe(true);
        expect(plan.instructionDirectories).toEqual(['/a', '/b', '/r']);
        expect(plan.allowPaths).toEqual(['/a', '/b', '/r']);
        expect(plan.sandbox).toEqual({ readwritePaths: ['/a', '/b', '/home/u/.coc', '/tmp'], readonlyPaths: ['/b', '/r'] });
        expect(plan.isolatePlugins).toBe(true);
        expect(plan.loadMcp).toBe(false);
    });

    it('keeps empty directory lists as given', () => {
        const plan = native.copilotPlanSession({ ...base, additionalDirectories: [] });
        expect(plan.instructionDirectories).toEqual([]);
        expect(plan.sandbox).toBeUndefined();
    });

    it('answers the small choices', () => {
        expect(native.copilotMcpServersChoice(2, false)).toBe('use');
        expect(native.copilotMcpServersChoice(0, true)).toBe('disable');
        expect(native.copilotMcpServersChoice(0, false)).toBe('omit');
        expect(native.copilotUsesStreaming(false, false, 120_000)).toBe(false);
        expect(native.copilotUsesStreaming(false, false, 120_001)).toBe(true);
        expect(native.copilotUsesStreaming(false, true, 0)).toBe(true);
        expect(native.copilotPermissionRoute(true, true, true)).toBe('approve-once');
        expect(native.copilotPermissionRoute(false, true, true)).toBe('reject');
        expect(native.copilotPermissionRoute(false, false, true)).toBe('handler');
        expect(native.copilotAnswerOutcome(false, 0)).toBe('reply');
        expect(native.copilotAnswerOutcome(true, 2)).toBe('tools-only');
        expect(native.copilotAnswerOutcome(true, 0)).toBe('no-response');
    });

    it('picks remote unrouted servers for the OAuth probe', () => {
        expect(native.copilotOauthProbeServers([
            { name: 'local', routed: false },
            { name: 'http', kind: 'http', routed: false },
            { name: 'routed', kind: 'sse', routed: true },
            { name: 'sse', kind: 'sse', routed: false },
        ])).toEqual(['http', 'sse']);
    });

    it('moves a lost default model to Auto and remembers it', () => {
        expect(native.isCopilotModelUnavailableError('Model "gpt-x" is not available.')).toBe(true);
        expect(native.isCopilotModelUnavailableError('Model "" is not available')).toBe(false);
        expect(native.isCopilotModelUnavailableError('rate limited')).toBe(false);
        const fallback = createCopilotModelFallback();
        expect(fallback.startOnAuto('gpt-x', true)).toBe(false);
        expect(fallback.retryOnAuto('gpt-x', false, 'gpt-x', 'Model "gpt-x" is not available')).toBe(false);
        expect(fallback.retryOnAuto('gpt-x', true, 'gpt-x', 'boom')).toBe(false);
        expect(fallback.retryOnAuto('gpt-x', true, 'gpt-x', 'Model "gpt-x" is not available')).toBe(true);
        expect(fallback.startOnAuto('gpt-x', true)).toBe(true);
        expect(fallback.startOnAuto('gpt-y', true)).toBe(false);
    });
});

describe('Copilot roots, quota and compaction numbers through the addon', () => {
    const base = {
        hasModel: false, hasReasoningEffort: false, streaming: false, hasChunkCallback: false,
        hasPluginDirectories: false, loadDefaultMcp: true, hasExplicitMcp: false,
        cocHome: '/home/u/.coc', tempDir: '/tmp', platform: 'linux',
    };

    it.skipIf(process.platform === 'win32')('resolves extra roots against the working directory', () => {
        const plan = loadNativeCopilotRequest().copilotPlanSession({
            ...base, workingDirectory: '/w/a', additionalDirectories: ['../b'], readOnlyDirectories: ['ro'],
        });
        expect(plan.allowPaths).toEqual(['/w/b', '/w/a/ro']);
        expect(plan.sandbox?.readonlyPaths).toEqual(['/w/a/ro']);
    });

    it('resolves Windows roots with win32 rules', () => {
        const plan = loadNativeCopilotRequest().copilotPlanSession({
            ...base, platform: 'win32', workingDirectory: 'C:\\w\\a', additionalDirectories: ['..\\b'],
        });
        expect(plan.allowPaths).toEqual(['C:\\w\\b']);
    });

    it('maps quota percentages to fractions', () => {
        expect(normalizeCopilotAccountQuota({
            quotaSnapshots: { chat: { entitlement: 10, remainingPercentage: 25 }, over: { remainingPercentage: 140 } },
        })).toEqual({ quotaSnapshots: { chat: { entitlement: 10, remainingPercentage: 0.25 }, over: { remainingPercentage: 1 } } });
        expect(normalizeCopilotAccountQuota(undefined)).toEqual({ quotaSnapshots: {} });
    });

    it('keeps usable compaction context numbers', () => {
        expect(copilotCompactContextUsage({ tokenLimit: 100, currentTokens: -1, conversationTokens: 4 }))
            .toEqual({ tokenLimit: 100, conversationTokens: 4 });
        expect(copilotCompactContextUsage({})).toBeUndefined();
        expect(copilotCompactContextUsage(undefined)).toBeUndefined();
    });
});
