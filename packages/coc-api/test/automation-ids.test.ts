import { describe, expect, it } from 'vitest';
import { automationScope, decodeAutomationId, encodeAutomationId, fromBase64Url, toBase64Url } from '../src';

describe('automation ids', () => {
    it('round-trips ids and scopes project workspaces by project', () => {
        const id = encodeAutomationId('repo/with slash', 'nightly:check');
        expect(id).not.toMatch(/[+/=]/);
        expect(decodeAutomationId(id)).toEqual({ workspaceId: 'repo/with slash', scheduleId: 'nightly:check' });
        expect(decodeAutomationId('junk')).toBeUndefined();
        expect(automationScope('group-app')).toEqual({ projectId: 'group-app' });
        expect(automationScope('ws-1')).toEqual({ repoId: 'ws-1' });
    });

    it('round-trips UTF-8 text through base64url', () => {
        const text = 'ünïcode / plus+';
        expect(fromBase64Url(toBase64Url(text))).toBe(text);
    });
});
