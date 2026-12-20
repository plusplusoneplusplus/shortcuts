import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as browser from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import * as native from '../src/shared-models';
import { parsePullRequestUrl, resolveReasoningSelection } from '../src';
import { renderSharedModelTypes } from '../scripts/shared-model-types.mjs';

function model(raw?: string[], contract?: string[], defaultEffort?: string, family?: string): native.ModelInfo {
    return {
        id: 'catalog-id',
        name: 'Catalog model',
        capabilities: {
            family,
            supports: { vision: false, reasoningEffort: true, reasoning_effort: raw },
            limits: { max_context_window_tokens: 200_000 },
        },
        supportedReasoningEfforts: contract,
        defaultReasoningEffort: defaultEffort,
    };
}

function outcome<T>(run: () => T): { value: T } | { error: string } {
    try {
        return { value: run() };
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        return { error: error.message };
    }
}

describe('shared models Rust boundary', () => {
    it('exposes model selection and PR parsing together through the public native API', () => {
        expect(resolveReasoningSelection({ modelId: 'variant-high' })).toStrictEqual({
            modelId: 'variant',
            reasoningEffort: 'high',
        });
        expect(parsePullRequestUrl('https://github.com/org/repo/pull/42')).toMatchObject({
            provider: 'github',
            repoPath: 'org/repo',
            number: 42,
        });
    });

    it('matches unknown, empty, disabled and normalized capability lists', () => {
        expect(native.nativeSharedModelsStatus().loaded).toBe(true);
        expect(native.loadNativeSharedModels().knownReasoningEfforts()).toEqual(browser.KNOWN_REASONING_EFFORTS);
        const values = [undefined, null, 'high', 1, {}, [], ['max'], ['high', 'low', 'high', null, 3, {}, 'xhigh']];
        for (const reasoningEffort of [undefined, false, true]) {
            for (const raw of values) {
                for (const contract of values) {
                    const metadata: native.ReasoningModelMetadata = {
                        capabilities: { supports: { reasoningEffort, reasoning_effort: raw } },
                        supportedReasoningEfforts: contract,
                    };
                    expect(native.getSupportedReasoningEfforts(metadata))
                        .toStrictEqual(browser.getSupportedReasoningEfforts(metadata));
                }
            }
        }
        for (const metadata of [undefined, {}, { capabilities: {} }]) {
            expect(native.getSupportedReasoningEfforts(metadata))
                .toStrictEqual(browser.getSupportedReasoningEfforts(metadata));
        }
    });

    it('matches defaults, overrides, family rewrites, suffix inference and exact errors', () => {
        const lists = [undefined, [], ['max'], ['high'], ['xhigh'], ['medium', 'low'], ['low', 'high', 'high', 'xhigh']];
        const ids = [undefined, '', 'plain-model', 'variant-high', 'variant-xhigh', '-high', 'unicode-\u{1F600}-medium'];
        const models: Array<native.ModelInfo | undefined> = [undefined];
        for (const raw of lists) {
            for (const contract of lists) {
                for (const defaultEffort of [undefined, 'max', 'low', 'medium', 'xhigh']) {
                    models.push(model(raw, contract, defaultEffort));
                }
            }
        }
        models.push(model(['high', 'medium'], ['low'], 'high', 'base-family'));
        models.push(model(['xhigh'], ['medium'], 'medium', 'variant-xhigh'));
        models.push({ ...model(['high'], ['high']), capabilities: {
            ...model().capabilities,
            supports: { vision: false, reasoningEffort: false, reasoning_effort: ['high'] },
        } });
        for (const metadata of models) {
            for (const modelId of ids) {
                for (const requestedEffort of [undefined, ...native.KNOWN_REASONING_EFFORTS]) {
                    const options = { modelId, requestedEffort, model: metadata };
                    expect(outcome(() => native.resolveReasoningEffort(options)), JSON.stringify(options))
                        .toStrictEqual(outcome(() => browser.resolveReasoningEffort(options)));
                    expect(outcome(() => native.resolveReasoningSelection(options)), JSON.stringify(options))
                        .toStrictEqual(outcome(() => browser.resolveReasoningSelection(options)));
                }
            }
        }
        const invalid = { model: model(['high']), requestedEffort: 'max' as native.ReasoningEffort };
        expect(outcome(() => native.resolveReasoningEffort(invalid)))
            .toStrictEqual(outcome(() => browser.resolveReasoningEffort(invalid)));
    });

    it('keeps generated model declarations identical on both sides and fails on missing types', () => {
        const bindings = fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8');
        const expected = renderSharedModelTypes(bindings);
        for (const file of ['../src/generated-model-types.ts', '../../coc-shared/src/models/generated-types.ts']) {
            expect(fs.readFileSync(path.join(__dirname, file), 'utf8')).toBe(expected);
        }
        expect(expected).not.toMatch(/\bimport\b/);
        expect(() => renderSharedModelTypes('')).toThrow(/omitted shared model string enum/);
        expect(() => renderSharedModelTypes(bindings.replace('interface ModelInfo', 'interface MissingModelInfo')))
            .toThrow(/omitted shared model type ModelInfo/);
    });

    it('reads partial provider metadata without requiring unrelated catalog fields', () => {
        const models = [
            {},
            { supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' },
            { capabilities: { supports: { reasoning_effort: ['low', 'high'] } } },
            { capabilities: { family: 'base', supports: { reasoning_effort: ['high', 3, null, 'high'] } } },
            { capabilities: { supports: { reasoningEffort: false, reasoning_effort: ['high'] } } },
            { capabilities: { supports: { reasoning_effort: 'high' } }, supportedReasoningEfforts: ['medium'] },
        ];
        for (const metadata of models) {
            for (const requestedEffort of [undefined, ...native.KNOWN_REASONING_EFFORTS]) {
                const options = { modelId: 'variant-high', model: metadata, requestedEffort } as native.ResolveReasoningEffortOptions;
                expect(outcome(() => native.resolveReasoningSelection(options)))
                    .toStrictEqual(outcome(() => browser.resolveReasoningSelection(options)));
            }
        }
    });
});
