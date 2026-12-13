import { existsSync } from 'node:fs';
import path from 'node:path';

export type TiptapPackage = 'tiptap-kit' | 'tiptap-react' | 'tiptap-embeds';

/**
 * Absolute path to a file inside an installed tiptap package's `dist/`.
 *
 * The tiptap packages come from npm, so tests that read their CSS or built
 * modules look them up in node_modules the way Node does: from this package
 * upwards, which covers both a hoisted and a nested install. Their `exports`
 * map does not expose package.json, so `require.resolve` can't be used here.
 */
export function tiptapDistPath(pkg: TiptapPackage, ...parts: string[]): string {
    let dir = path.resolve(__dirname, '../..');
    for (;;) {
        const candidate = path.join(dir, 'node_modules', '@plusplusoneplusplus', pkg);
        if (existsSync(path.join(candidate, 'package.json'))) {
            return path.join(candidate, 'dist', ...parts);
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error(`@plusplusoneplusplus/${pkg} is not installed`);
        }
        dir = parent;
    }
}
