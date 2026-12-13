import { describe, it, expect } from 'vitest';
import { resolveDocumentImagePath } from '../../../../src/react/shared/file-viewer/workspacePreview';

describe('resolveDocumentImagePath', () => {
    it('resolves against the document folder', () => {
        expect(resolveDocumentImagePath('README.md', 'packages/app/icon.png')).toBe('packages/app/icon.png');
        expect(resolveDocumentImagePath('docs/guide.md', './img/a.png')).toBe('docs/img/a.png');
        expect(resolveDocumentImagePath('docs/deep/guide.md', '../../assets/a.png')).toBe('assets/a.png');
    });

    it('keeps absolute paths and works from an absolute document path', () => {
        expect(resolveDocumentImagePath('docs/guide.md', '/abs/a.png')).toBe('/abs/a.png');
        expect(resolveDocumentImagePath('/repo/docs/guide.md', '../a.png')).toBe('/repo/a.png');
        expect(resolveDocumentImagePath('/repo/guide.md', '../../../a.png')).toBe('/a.png');
    });

    it('drops query and fragment and decodes escapes', () => {
        expect(resolveDocumentImagePath('README.md', 'docs/a%20b.png?raw=true#x')).toBe('docs/a b.png');
    });
});
