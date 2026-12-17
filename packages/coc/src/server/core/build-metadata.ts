/** Identity of the loaded server artifact, fixed for this process's lifetime. */
function loadBuildInfo(): { BUILD_VERSION: string; BUILD_COMMIT: string } {
    try {
        return require('./build-info');
    } catch (error) {
        // Source-only test/dev runs need not have run prebuild. Do not mask a
        // broken generated module or substitute a nearby npm package manifest.
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'MODULE_NOT_FOUND' ||
            !error.message.startsWith("Cannot find module './build-info'")) {
            throw error;
        }
        return { BUILD_VERSION: 'dev', BUILD_COMMIT: 'dev' };
    }
}

const buildInfo = loadBuildInfo();

export function readCocVersion(): string {
    return buildInfo.BUILD_VERSION;
}

export function readBuildCommit(): string {
    return buildInfo.BUILD_COMMIT;
}
