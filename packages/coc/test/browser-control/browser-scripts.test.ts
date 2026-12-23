/** coc-server includes the page's own scripts as JavaScript; they must be the ones in `src/browser-control`. */
import * as fs from 'fs';
import * as path from 'path';
import { expect, it } from 'vitest';
import { browserScripts, SCRIPTS_DIR } from '../../scripts/build-browser-scripts.mjs';

it('has the current page scripts in coc-server (else run `node scripts/build-browser-scripts.mjs`)', () => {
    const made: Record<string, string> = browserScripts();
    expect(fs.readdirSync(SCRIPTS_DIR).sort()).toEqual(Object.keys(made).sort());
    for (const [file, text] of Object.entries(made)) {
        expect(fs.readFileSync(path.join(SCRIPTS_DIR, file), 'utf8').replace(/\r\n/g, '\n'), file).toBe(text);
    }
});
