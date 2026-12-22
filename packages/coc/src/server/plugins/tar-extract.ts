/**
 * GitHub tarball extraction lives in coc-native (`rust/core/src/plugins/tar.rs`);
 * this module keeps the import path the sandbox plugin code uses.
 */

export { extractGitHubTarball, normalizeRepoPath } from '@plusplusoneplusplus/coc-native';
export type { TarExtractOptions, TarExtractResult } from '@plusplusoneplusplus/coc-native';
