/**
 * SPA Dashboard Tests — escapeHtml helper
 */

import { describe, it, expect } from 'vitest';
import { escapeHtml } from './spa-test-helpers';

describe('escapeHtml', () => {
    it('escapes all special chars in one string', () => {
        expect(escapeHtml('<a href="x">&')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;');
    });
});
