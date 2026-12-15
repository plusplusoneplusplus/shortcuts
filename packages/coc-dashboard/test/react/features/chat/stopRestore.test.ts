import { describe, it, expect } from 'vitest';
import { composerTextAfterStop, stopRestoreNotice } from '../../../../src/react/features/chat/stopRestore';

describe('Stop restores queued messages to the composer', () => {
    it('puts queued text after the current draft, oldest first', () => {
        expect(composerTextAfterStop('  half typed ', ['fix the docs', ' run lint '])).toBe('half typed\n\nfix the docs\n\nrun lint');
    });

    it('uses only the queued text when the composer is empty, skipping blanks', () => {
        expect(composerTextAfterStop('', ['one', '  ', 'two'])).toBe('one\n\ntwo');
    });

    it('says how many messages came back', () => {
        expect(stopRestoreNotice(1)).toBe('Stopped. Your queued message is back in the message box.');
        expect(stopRestoreNotice(2)).toBe('Stopped. Your 2 queued messages are back in the message box.');
    });
});
