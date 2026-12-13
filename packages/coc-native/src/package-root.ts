import * as path from 'path';

/**
 * The package root, given the folder of this package's `src/` code. Tests run
 * that code from `src/`, compiled code from `dist/src/` (the build also
 * compiles the SDK wrappers under `dist/sdks/`), so the root is one or two
 * levels up. Decided from the path alone, so it holds inside `app.asar` too.
 */
export function packageRootFrom(srcDir: string): string {
    const parent = path.dirname(srcDir);
    return path.basename(parent) === 'dist' ? path.dirname(parent) : parent;
}
