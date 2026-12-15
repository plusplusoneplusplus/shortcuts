/** Binary formats the workspace text/image preview cannot display. */
const BINARY_EXTENSIONS = new Set([
    'mp3', 'mp4', 'avi', 'mov', 'mkv', 'wav', 'flac',
    'zip', 'tar', 'gz', 'bz2', '7z', 'rar',
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
    'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a',
    'woff', 'woff2', 'ttf', 'eot', 'otf',
]);

/** Match the preview endpoint's format policy before choosing a file viewer. */
export function isUnsupportedWorkspacePreviewFile(path: string): boolean {
    const name = path.replace(/\\/g, '/').split('/').pop() ?? '';
    const dot = name.lastIndexOf('.');
    return dot > 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}
