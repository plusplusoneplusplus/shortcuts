import { describe, expect, it } from 'vitest';
import { MONACO_WORKERS, monacoWorkerFile, monacoWorkerUrl } from '../src/workers';

describe('Monaco workers', () => {
    it('maps every language label to a worker that is built', () => {
        const built = new Set(MONACO_WORKERS.map(worker => worker.out));
        for (const label of ['editorWorkerService', 'json', 'css', 'scss', 'less', 'html', 'handlebars', 'razor', 'typescript', 'javascript']) {
            expect(built.has(monacoWorkerFile(label))).toBe(true);
        }
    });

    it('serves workers from the site root', () => {
        expect(monacoWorkerUrl('typescript')).toBe('/ts.worker.js');
        expect(monacoWorkerUrl('scss')).toBe('/css.worker.js');
        expect(monacoWorkerUrl('razor')).toBe('/html.worker.js');
        expect(monacoWorkerUrl('unknown')).toBe('/editor.worker.js');
    });
});
