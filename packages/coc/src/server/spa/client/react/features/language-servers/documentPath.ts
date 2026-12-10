import { toForwardSlashes } from '@plusplusoneplusplus/coc-agent-sdk/platform/path-utils';

/** The workspace-relative spelling used by language documents and their URIs. */
export function normalizeLanguageDocumentPath(path: string): string {
    return toForwardSlashes(path).replace(/^\/+/, '');
}
