/**
 * Monaco worker URLs must point at files the server actually serves.
 *
 * A worker URL without a file gets the dashboard's page, so the
 * browser runs HTML as the worker and Monaco's diff editor never gets line
 * changes (the Editor diff view showed files with no highlights).
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { MONACO_WORKERS, monacoWorkerUrl } from '@plusplusoneplusplus/monaco-kit/workers';

const LABELS = ['editorWorkerService', 'json', 'css', 'scss', 'less', 'html', 'handlebars', 'razor', 'typescript', 'javascript'];

/** Worker file names coc-dashboard's `scripts/build.mjs` writes into its `dist/`. */
function builtWorkerFiles(): string[] {
    const script = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'coc-dashboard', 'scripts', 'build.mjs'), 'utf-8');
    expect(script, 'build.mjs builds monaco-kit\'s worker list').toContain(
        "import { MONACO_WORKERS } from '../../monaco-kit/src/workers.ts';",
    );
    return MONACO_WORKERS.map(worker => worker.out);
}

describe('monacoWorkerUrl', () => {
    it('maps every label to a worker file the client build emits', () => {
        const built = builtWorkerFiles();
        expect(built).toContain('editor.worker.js');
        for (const label of LABELS) {
            const url = monacoWorkerUrl(label);
            expect(url.startsWith('/'), url).toBe(true);
            expect(built, `${label} → ${url}`).toContain(url.slice(1));
        }
    });
});
