/**
 * Read-only folders reach Claude Code as permission rules, never as
 * `--add-dir` folders (those are writable in its sandbox).
 */

import { describe, expect, it } from 'vitest';
import { claudeReadOnlyRules } from '../../src/claude-sdk-service';

describe('claudeReadOnlyRules', () => {
    it('allows reads and denies edits under each POSIX folder', () => {
        expect(claudeReadOnlyRules(['/w/ro/', '/w/other/./x/..', ''], 'darwin')).toEqual({
            allow: ['Read(//w/ro/**)', 'Read(//w/other/**)'],
            deny: ['Edit(//w/ro/**)', 'Edit(//w/other/**)'],
        });
    });

    it('writes Windows folders in POSIX form with a lower-case drive', () => {
        expect(claudeReadOnlyRules(['C:\\Repos\\B\\', 'd:/x'], 'win32')).toEqual({
            allow: ['Read(//c/Repos/B/**)', 'Read(//d/x/**)'],
            deny: ['Edit(//c/Repos/B/**)', 'Edit(//d/x/**)'],
        });
    });

    it('is empty without read-only folders', () => {
        expect(claudeReadOnlyRules(undefined)).toEqual({ allow: [], deny: [] });
    });
});
