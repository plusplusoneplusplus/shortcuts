/**
 * Node-only platform utilities shared across CoC packages.
 *
 * Execution transport stays in TypeScript. Path and workspace helpers are
 * exported by coc-native; browser path helpers live in coc-shared/path-utils.
 */

export { execAsync, execFileAsync } from './exec-utils';
