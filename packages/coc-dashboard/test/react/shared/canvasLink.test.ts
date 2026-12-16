import { describe, expect, it } from 'vitest';
import { isArtifactCanvasType, parseCanvasLink } from '../../../src/react/shared/canvasLink';
import { buildCanvasReference } from '@plusplusoneplusplus/coc-shared/coc';

describe('parseCanvasLink', () => {
    const owner = { serverIdentity: 'source-identity', workspaceId: 'sandbox-source', processId: 'queue_source' };
    it('round-trips an exact report owner without an endpoint or connection alias', () => {
        const href = buildCanvasReference({ canvasId: 'report', artifact: true, owner });
        expect(parseCanvasLink(href)).toEqual({ canvasId: 'report', artifact: true, owner });
    });

    it.each([
        '?server=source&workspace=sandbox',
        '?server=source&workspace=sandbox&chat=thread&server=other',
        '?server=source&workspace=..%2Fsecret&chat=thread',
        '?server=https%3A%2F%2Fexample.test&workspace=sandbox&chat=thread',
        '?server=source&workspace=sandbox&chat=thread&url=https',
    ])('rejects invalid owner fields (%s)', suffix => {
        expect(parseCanvasLink(`artifact://report${suffix}`)).toBeNull();
    });

    it.each(['abc', 'A-1', 'a'.repeat(128)])('accepts canvas://%s', id => {
        expect(parseCanvasLink(`canvas://${id}`)).toEqual({ canvasId: id, artifact: false });
    });

    it.each(['abc', 'A-1'])('accepts artifact://%s as an artifact link', id => {
        expect(parseCanvasLink(`artifact://${id}`)).toEqual({ canvasId: id, artifact: true });
        expect(parseCanvasLink(`ARTIFACT://${id}`)).toEqual({ canvasId: id, artifact: true });
    });

    it.each([
        'canvas://',
        'canvas://a/b',
        'canvas://-x',
        `canvas://${'a'.repeat(129)}`,
        'artifact://',
        'artifact://a/b',
        'https://example.com',
        'coc://canvas/abc',
        'src/canvas://abc',
        'xartifact://abc',
    ])('rejects %s', href => {
        expect(parseCanvasLink(href)).toBeNull();
    });
});

describe('isArtifactCanvasType', () => {
    it.each(['markdown', 'code', 'excalidraw', 'html', 'image'])('treats %s as an artifact', type => {
        expect(isArtifactCanvasType(type)).toBe(true);
    });

    it.each(['kusto', 'copilot-extension', undefined, ''])('keeps %s as a canvas', type => {
        expect(isArtifactCanvasType(type)).toBe(false);
    });
});
