import { describe, expect, it } from 'vitest';
import { Marked } from 'marked';
import { mathMarkedExtension } from '@plusplusoneplusplus/tiptap-kit/math';
import { createMarkdown } from '../../../../src/shared/markdown/markdownCore';

const flavor = { breaks: false, code: 'plain' as const };

function originalMarkdown(breaks = false) {
    const engine = createMarkdown({ ...flavor, breaks });
    // Keep all dashboard rendering options; restore only the dependency's start hints.
    engine.defaults.extensions!.startInline = new Marked().use(mathMarkedExtension).defaults.extensions!.startInline;
    return engine;
}

function medianTime(render: () => unknown, samples = 5): number {
    render();
    const times = Array.from({ length: samples }, () => {
        const start = performance.now();
        render();
        return performance.now() - start;
    });
    return times.sort((a, b) => a - b)[Math.floor(samples / 2)];
}

describe('cached math start hints', () => {
    it.each([
        'Before **bold $x^2$ middle** after $y$ end.',
        'Before [link $x$ middle](/page) after $y$ end.',
        '| Label | Value |\n| --- | --- |\n| **bold $x$** | middle $y$ end |',
        'Several $x$ and \\(y\\) and \\[z\\] and $$w$$ on one line.',
        'Escaped \\$x and \\$y, then $z$ end.',
        'Prices $5 and $10, then $x$ end.',
        'No formulas: **bold**, `code`, [link](/page), and <a text.',
        '**no formula** then [with $x$](/page) then **with $y$**.',
        '**$x$** and **$y$** and **no math** and **$z$**.',
        'Streaming $unfinished',
        '`$literal$` then $x$ and \\$5.',
    ])('keeps the original HTML for %s', source => {
        expect(createMarkdown(flavor).parse(source)).toBe(originalMarkdown().parse(source));
    });

    it('renders consecutive texts independently on the same instance', () => {
        const engine = createMarkdown(flavor);
        const original = originalMarkdown();
        const sources = [
            '**no formulas here** '.repeat(20),
            '**middle $x$ end** and [middle \\(y\\) end](/page)',
            'Prices $5 and $10; no formulas.',
            '| a | b |\n| --- | --- |\n| $z$ | text |',
        ];
        for (let repeat = 0; repeat < 2; repeat++) {
            for (const source of sources) expect(engine.parse(source)).toBe(original.parse(source));
        }
    });

    it.each(['<a ', '**a** '])('scales below quadratic for repeated %s', unit => {
        const engine = createMarkdown(flavor);
        const short = unit.repeat(Math.ceil(32_000 / unit.length));
        const long = short + short;
        // Warm both sizes and use medians to leave room for scheduling and GC noise.
        engine.parse(long);
        const smallMs = medianTime(() => engine.parse(short), 7);
        const largeMs = medianTime(() => engine.parse(long), 7);
        console.info('Markdown scaling', { unit, smallMs, largeMs, ratio: largeMs / smallMs });
        expect(largeMs).toBeLessThan(smallMs * 3.5);
    }, 60_000);

    it('reports before/after times for realistic 30,000-character replies', () => {
        const item = '- Review **the result** with `sample()` and [the guide](https://example.com/guide).\n';
        for (const formulas of [0, 10]) {
            const math = ' The result is $x^2 + y^2 = z^2$.';
            const lines = Array.from(
                { length: Math.floor((30_000 - formulas * math.length) / item.length) },
                (_, index) => index % 35 === 0 && index / 35 < formulas
                    ? item.trimEnd() + math + '\n'
                    : item,
            );
            const prose = lines.join('');
            const source = prose + ' '.repeat(30_000 - prose.length);
            expect(source).toHaveLength(30_000);
            const before = originalMarkdown(true);
            const after = createMarkdown({ ...flavor, breaks: true });
            expect(after.parse(source)).toBe(before.parse(source));
            const beforeMs = medianTime(() => before.parse(source));
            const afterMs = medianTime(() => after.parse(source));
            console.info('30,000-character chat reply', { formulas, beforeMs, afterMs });
        }
    }, 60_000);
});
