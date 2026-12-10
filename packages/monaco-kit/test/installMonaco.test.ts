import { beforeEach, describe, expect, it, vi } from 'vitest';

const loaderConfig = vi.hoisted(() => vi.fn());
vi.mock('@monaco-editor/react', () => ({ default: () => null, loader: { config: loaderConfig } }));

import { installMonaco } from '../src/installMonaco';

function fakeMonaco() {
    const registered: string[] = [];
    return {
        registered,
        languages: {
            getLanguages: () => registered.map(id => ({ id })),
            register: vi.fn(({ id }: { id: string }) => { registered.push(id); }),
            setLanguageConfiguration: vi.fn(),
            setMonarchTokensProvider: vi.fn(),
        },
    };
}

type Env = { MonacoEnvironment?: { getWorkerUrl(moduleId: string, label: string): string } };

beforeEach(() => {
    loaderConfig.mockClear();
    delete (globalThis as Env).MonacoEnvironment;
});

describe('installMonaco', () => {
    it('configures the local bundle, registers TLA+ and Lean, and serves workers from the site root', () => {
        const monaco = fakeMonaco();
        installMonaco(monaco as never);

        expect(loaderConfig).toHaveBeenCalledWith({ monaco });
        expect(monaco.registered).toEqual(expect.arrayContaining(['tla', 'lean']));
        expect((globalThis as Env).MonacoEnvironment!.getWorkerUrl('', 'json')).toBe('/json.worker.js');
    });

    it('uses a host worker URL resolver', () => {
        installMonaco(fakeMonaco() as never, { getWorkerUrl: label => `/static/${label}.js` });

        expect((globalThis as Env).MonacoEnvironment!.getWorkerUrl('', 'css')).toBe('/static/css.js');
    });
});
