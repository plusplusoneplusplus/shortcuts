import { describe, it, expect } from 'vitest';
import {
    CANVAS_CACHE_MAX_CONTENT, CANVAS_CACHE_MAX_ENTRIES, forgetCanvas, readCachedCanvas, rememberCanvas,
} from '../../../../src/react/features/canvas/canvasRecordCache';
import { recordDoc } from '../../../helpers/canvas-rpc';

const canvas = (id: string, content = 'body') => recordDoc({ id, content, revision: 1 });

describe('canvasRecordCache', () => {
    it('keys records by workspace and id', () => {
        rememberCanvas('ws-a', canvas('one', 'A'));
        rememberCanvas('ws-b', canvas('one', 'B'));
        expect(readCachedCanvas('ws-a', 'one')?.content).toBe('A');
        expect(readCachedCanvas('ws-b', 'one')?.content).toBe('B');
        expect(readCachedCanvas('ws-a', 'two')).toBeNull();
    });

    it('drops the least recently used record past the entry limit', () => {
        for (let i = 0; i < CANVAS_CACHE_MAX_ENTRIES; i++) rememberCanvas('ws', canvas(`c${i}`));
        readCachedCanvas('ws', 'c0'); // now most recently used
        rememberCanvas('ws', canvas('extra'));
        expect(readCachedCanvas('ws', 'c0')).not.toBeNull();
        expect(readCachedCanvas('ws', 'c1')).toBeNull();
        expect(readCachedCanvas('ws', 'extra')).not.toBeNull();
    });

    it('does not keep oversized content, and drops an older copy of it', () => {
        rememberCanvas('ws', canvas('img', 'small'));
        rememberCanvas('ws', canvas('img', 'x'.repeat(CANVAS_CACHE_MAX_CONTENT + 1)));
        expect(readCachedCanvas('ws', 'img')).toBeNull();
    });

    it('forgets a record on request', () => {
        rememberCanvas('ws', canvas('gone'));
        forgetCanvas('ws', 'gone');
        expect(readCachedCanvas('ws', 'gone')).toBeNull();
    });
});
