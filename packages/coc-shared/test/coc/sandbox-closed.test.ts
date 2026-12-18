import { describe, expect, it } from 'vitest';
import { plainChatFailure, SANDBOX_CLOSED_MESSAGE } from '../../src/coc/sandbox-closed';

describe('plainChatFailure', () => {
    it.each([
        'Error: Copilot SDK error: Working directory /Users/me/.coc/sandboxes/sb2e6889b7f881 does not exist or is not a directory.',
        'Copilot SDK error: Working directory /Users/me/.coc/sandboxes/sb2e6889b7f881/app does not exist or is not a directory.',
        'Error: Working directory C:\\Users\\me\\.coc\\sandboxes\\sb2e6889b7f881\\app does not exist or is not a directory',
    ])('words an old missing sandbox folder failure plainly: %s', text => {
        expect(plainChatFailure(text)).toBe(SANDBOX_CLOSED_MESSAGE);
    });

    it('leaves other text alone, including a missing folder outside a sandbox', () => {
        const other = 'Error: Copilot SDK error: Working directory /work/app does not exist or is not a directory.';
        expect(plainChatFailure(other)).toBe(other);
        expect(plainChatFailure('Error: rate limited')).toBe('Error: rate limited');
        expect(plainChatFailure(undefined)).toBeUndefined();
        expect(plainChatFailure('')).toBe('');
    });
});
