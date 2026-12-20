/** Binary formats the workspace text/image preview cannot display. */
import { WORKSPACE_PREVIEW_BINARY_EXTENSIONS } from './generated-helper-types';
const BINARY_EXTENSIONS: ReadonlySet<string> = new Set(WORKSPACE_PREVIEW_BINARY_EXTENSIONS);

/** Match the preview endpoint's format policy before choosing a file viewer. */
export function isUnsupportedWorkspacePreviewFile(path: string): boolean {
    const name = path.replace(/\\/g, '/').split('/').pop() ?? '';
    const dot = name.lastIndexOf('.');
    return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
