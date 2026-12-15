/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { recordDoc, type RecordFields } from '../../../helpers/canvas-rpc';

vi.mock('../../../../src/react/features/repo-detail/explorer/MonacoFileEditor', () => ({
    MonacoFileEditor: ({ language, value }: { language: string; value: string }) => (
        <div data-testid="monaco" data-language={language}>{value}</div>
    ),
    getMonacoLanguage: () => 'plaintext',
}));
vi.mock('@excalidraw/excalidraw', () => ({ Excalidraw: () => null }));
vi.mock('../../../../src/react/hooks/ui/useMermaid', () => ({ useMermaid: () => {} }));

import { CanvasBodyRenderer } from '../../../../src/react/features/canvas/components/CanvasBodyRenderer';
import { canvasKind } from '../../../../src/react/features/canvas/canvas-panel-model';
import { HTML_ARTIFACT_CSP, withArtifactCsp } from '../../../../src/react/features/canvas/HtmlArtifactView';
import { imageArtifactSrc } from '../../../../src/react/features/canvas/ImageArtifactView';

function record(overrides: Partial<RecordFields>): RecordFields & { workspaceId: string; content: string } {
    return {
        id: 'page-1', workspaceId: 'ws', title: 'Page', type: 'html', content: '',
        revision: 1, lastEditor: 'ai', createdAt: '', updatedAt: '', ...overrides,
    };
}

function body(fields: ReturnType<typeof record>, mode: 'preview' | 'edit' = 'preview') {
    const canvas = recordDoc(fields);
    return <CanvasBodyRenderer
        workspaceId={fields.workspaceId} canvasId={fields.id} canvas={canvas} kind={canvasKind(canvas, canvas.content)}
        loading={false} loadError={null} viewingVersion={null} viewingRevision={1}
        displayedContent={canvas.content} draft={canvas.content} mode={mode}
        onDraftChange={() => {}} onCanvasSaved={() => {}} onSelectionChange={() => {}}
        onImageMenu={() => {}} notify={() => {}}
    />;
}

afterEach(cleanup);

describe('withArtifactCsp', () => {
    const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`;

    it('puts the CSP first inside <head>, keeping the doctype first', () => {
        expect(withArtifactCsp('<!DOCTYPE html><html><head><title>x</title></head><body><script>1</script></body></html>'))
            .toBe(`<!DOCTYPE html><html><head>${meta}<title>x</title></head><body><script>1</script></body></html>`);
    });

    it('falls back to after <html>, after the doctype, or the very start', () => {
        expect(withArtifactCsp('<html lang="en"><body>x</body></html>')).toBe(`<html lang="en">${meta}<body>x</body></html>`);
        expect(withArtifactCsp('<!doctype html><p>x</p>')).toBe(`<!doctype html>${meta}<p>x</p>`);
        expect(withArtifactCsp('<p>x</p>')).toBe(`${meta}<p>x</p>`);
    });

    it('blocks the network and never grants same-origin', () => {
        expect(HTML_ARTIFACT_CSP).toContain("default-src 'none'");
        expect(HTML_ARTIFACT_CSP).not.toContain('sandbox');
        expect(HTML_ARTIFACT_CSP).not.toMatch(/https?:/);
    });
});

describe('HTML artifacts in the panel', () => {
    it('renders the page in a scripts-only sandboxed iframe with the CSP injected', () => {
        render(body(record({ content: '<h1>Hello</h1><script>document.title="x"</script>' })));
        const frame = screen.getByTestId('html-artifact-frame');
        expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
        expect(frame.getAttribute('srcdoc')).toContain('Content-Security-Policy');
        expect(frame.getAttribute('srcdoc')).toContain('<h1>Hello</h1>');
        expect(screen.queryByTestId('canvas-panel-preview')).toBeNull();
    });

    it('shows highlighted source on the Source tab', () => {
        render(body(record({ content: '<h1>Hello</h1>' })));
        fireEvent.click(screen.getByTestId('html-artifact-source'));
        expect(screen.queryByTestId('html-artifact-frame')).toBeNull();
        expect(screen.getByTestId('html-artifact-source-view')).toHaveTextContent('<h1>Hello</h1>');
    });

    it('edits HTML in Monaco with the html language', () => {
        render(body(record({ content: '<p>x</p>' }), 'edit'));
        expect(screen.getByTestId('monaco')).toHaveAttribute('data-language', 'html');
    });
});

describe('image artifacts in the panel', () => {
    it('renders the base64 content as a data URL image, even in edit mode', () => {
        const image = record({ id: 'shot-1', title: 'Shot', type: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=' });
        for (const mode of ['preview', 'edit'] as const) {
            render(body(image, mode));
            const img = screen.getByTestId('image-artifact-img');
            expect(img).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
            expect(img).toHaveAttribute('alt', 'Shot');
            expect(screen.queryByTestId('canvas-panel-editor')).toBeNull();
            cleanup();
        }
    });

    it('refuses non-raster MIME types', () => {
        expect(imageArtifactSrc('AA==', 'image/svg+xml')).toBeNull();
        expect(imageArtifactSrc('AA==', undefined)).toBeNull();
        expect(imageArtifactSrc('AA==', 'image/webp')).toBe('data:image/webp;base64,AA==');
    });
});
