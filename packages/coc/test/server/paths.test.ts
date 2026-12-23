import path from 'path';
import { describe, it, expect } from 'vitest';
import { getRepoDataPath } from '../../src/server/paths';

describe('getRepoDataPath', () => {
    it('returns canonical repo-scoped data file path', () => {
        const result = getRepoDataPath('/home/user/.coc', 'abc123', 'queue.json');
        expect(result).toBe(path.join('/home/user/.coc', 'repos', 'abc123', 'queue.json'));
    });
});
