import { loader } from '@monaco-editor/react';
import type * as Monaco from 'monaco-editor';
import { registerLeanLanguage } from './leanLanguage';
import { registerTlaLanguage, type TlaMonaco } from './tlaLanguage';
import { monacoWorkerUrl } from './workers';

export interface InstallMonacoOptions {
    /** URL for the worker serving a language label. Defaults to `monacoWorkerUrl(label)`. */
    getWorkerUrl?: (label: string) => string;
}

/**
 * Point `@monaco-editor/react` at a locally bundled Monaco (no CDN), register
 * the extra languages (TLA+, Lean) before any model exists, and set the worker
 * URLs. Call once, before any editor mounts.
 */
export function installMonaco(monaco: typeof Monaco, options: InstallMonacoOptions = {}): void {
    const getWorkerUrl = options.getWorkerUrl ?? monacoWorkerUrl;
    loader.config({ monaco });
    registerTlaLanguage(monaco as unknown as TlaMonaco);
    registerLeanLanguage(monaco);
    (globalThis as { MonacoEnvironment?: Monaco.Environment }).MonacoEnvironment = {
        getWorkerUrl: (_moduleId: string, label: string) => getWorkerUrl(label),
    };
}
