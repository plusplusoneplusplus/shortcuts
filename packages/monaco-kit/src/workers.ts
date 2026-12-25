/**
 * Monaco web workers: the bundle entries a host builds, and the URL each
 * language label loads.
 *
 * A host bundles every `MONACO_WORKERS` entry to `<out>` and serves it.
 * A URL the server cannot resolve usually falls back to an HTML page, so a
 * wrong path fails silently: the worker parses HTML and dies, and the diff
 * editor never receives line changes.
 */

export interface MonacoWorker {
    /** Module specifier of the worker entry inside `monaco-editor`. */
    entry: string;
    /** Output file name. */
    out: string;
}

export const MONACO_WORKERS: readonly MonacoWorker[] = [
    { entry: 'monaco-editor/editor/editor.worker.js', out: 'editor.worker.js' },
    { entry: 'monaco-editor/languages/features/json/json.worker.js', out: 'json.worker.js' },
    { entry: 'monaco-editor/languages/features/css/css.worker.js', out: 'css.worker.js' },
    { entry: 'monaco-editor/languages/features/html/html.worker.js', out: 'html.worker.js' },
    { entry: 'monaco-editor/languages/features/typescript/ts.worker.js', out: 'ts.worker.js' },
];

/** Worker file name for a Monaco language label. */
export function monacoWorkerFile(label: string): string {
    if (label === 'json') return 'json.worker.js';
    if (label === 'css' || label === 'scss' || label === 'less') return 'css.worker.js';
    if (label === 'html' || label === 'handlebars' || label === 'razor') return 'html.worker.js';
    if (label === 'typescript' || label === 'javascript') return 'ts.worker.js';
    return 'editor.worker.js';
}

/** Site-root URL of the worker for `label`. Hosts serving elsewhere pass `installMonaco` their own `getWorkerUrl`. */
export function monacoWorkerUrl(label: string): string {
    return `/${monacoWorkerFile(label)}`;
}
