/**
 * Browser-safe CoC logic shared by the dashboard and the server.
 *
 * Nothing in this package may import a Node built-in or a server package:
 * the dashboard bundles it, and it stays TypeScript when the server moves
 * to Rust. Server-side Rust code that must agree with it (for example
 * origin ids) should test against the same vectors as test/.
 */
export * from './editor/types';
export * from './editor/anchor-types';
export * from './editor/anchor';
export * from './editor/rendering';
export * from './editor/parsing';
export * from './utils/text-matching';
export * from './git/normalize-url';
export * from './git/repo-identity';
export * from './git/origin-id';
export * from './git/sha256';
export * from './git/pull-request-detection';
export * from './history-paging';
export * from './sse';
export * from './models/types';
export * from './models/model-info';
export * from './models/model-reasoning';
export * from './chat/visible-prompt-text';
