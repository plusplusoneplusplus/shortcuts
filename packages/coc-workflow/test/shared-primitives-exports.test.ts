import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const requirePackage = createRequire(import.meta.url);
const packageRoot = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
    typesVersions: Record<string, Record<string, string[]>>;
    dependencies: Record<string, string>;
};

const modules = [
    ['runtime/concurrency-limiter', 'runtime/concurrency-limiter'],
    ['config/defaults', 'config/defaults'],
    ['utils/prompt-resolver', 'utils/prompt-resolver'],
    ['utils/csv-reader', 'utils/csv-reader'],
    ['utils/template-engine', 'utils/template-engine'],
    ['skills/skill-resolver', 'skills/skill-resolver'],
] as const;

describe('shared primitives package boundary', () => {
    it.each(modules)('exports %s with matching runtime and declaration paths', (name, file) => {
        expect(manifest.exports[`./${name}`]).toBe(`./dist/${file}.js`);
        expect(manifest.typesVersions['*'][name]).toEqual([`dist/${file}.d.ts`]);
        expect(requirePackage.resolve(`@plusplusoneplusplus/coc-workflow/${name}`))
            .toBe(path.join(packageRoot, 'dist', `${file}.js`));
        expect(fs.existsSync(path.join(packageRoot, 'dist', `${file}.d.ts`))).toBe(true);
    });

    it('keeps primitives independent of consumers', () => {
        expect(manifest.dependencies).not.toHaveProperty('@plusplusoneplusplus/forge');
        expect(manifest.dependencies).not.toHaveProperty('@plusplusoneplusplus/coc');
    });

    it('builds its errors and cancellation on coc-core', () => {
        const root = requirePackage('@plusplusoneplusplus/coc-workflow');
        const errors = requirePackage('@plusplusoneplusplus/coc-core/errors');
        const cancellation = requirePackage('@plusplusoneplusplus/coc-core/runtime/cancellation');
        const limiter = requirePackage('@plusplusoneplusplus/coc-workflow/runtime/concurrency-limiter');
        expect(manifest.dependencies).toHaveProperty('@plusplusoneplusplus/coc-core');
        expect(root.ConcurrencyLimiter).toBe(limiter.ConcurrencyLimiter);
        expect(new root.CancellationError()).toBeInstanceOf(cancellation.CancellationError);
        expect(new root.WorkflowCancellationError()).toBeInstanceOf(errors.PipelineCoreError);
    });
});
