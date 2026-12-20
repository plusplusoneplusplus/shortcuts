import { compareVersions as nativeCompareVersions } from '@plusplusoneplusplus/coc-native';

/** Semver-style `major.minor.patch` comparison; implemented in coc-native. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
    return nativeCompareVersions(a, b);
}
