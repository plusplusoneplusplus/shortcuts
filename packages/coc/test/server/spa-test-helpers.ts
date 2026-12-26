import * as fs from 'fs';
import * as path from 'path';

/** Read the esbuild-bundled client JS for script content tests. */
export function getClientBundle(): string {
    const bundlePath = path.join(__dirname, '..', '..', '..', 'coc-dashboard', 'dist', 'bundle.js');
    return fs.readFileSync(bundlePath, 'utf8');
}
