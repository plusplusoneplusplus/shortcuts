/**
 * ProgrammerCalculatorCard — expression box, DEC/HEX/OCT/BIN readouts and a clickable bit grid.
 *
 * All arithmetic lives in `logic/calculator.ts`; this file only wires inputs to it.
 */

import { useState } from 'react';
import { CopyButton } from './CopyButton';
import {
    CALC_WIDTHS,
    bitsOf,
    evaluate,
    formatBinaryGrouped,
    formatReal,
    formatValue,
    realToBigInt,
    toHexLiteral,
    toggleBit,
    truncate,
    type CalcBase,
    type CalcWidth,
} from './logic/calculator';
import { tr } from '../../../i18n';

const INITIAL_EXPRESSION = '0xFF << 4';
const INITIAL_WIDTH: CalcWidth = 64;

const READOUTS: readonly { base: CalcBase; label: string }[] = [
    { base: 'dec', label: tr('devTools.dec') },
    { base: 'hex', label: tr('devTools.hex') },
    { base: 'oct', label: tr('devTools.oct') },
    { base: 'bin', label: tr('devTools.bin') },
];

export function ProgrammerCalculatorCard() {
    const [expression, setExpression] = useState(INITIAL_EXPRESSION);
    const [width, setWidth] = useState<CalcWidth>(INITIAL_WIDTH);
    const [signed, setSigned] = useState(false);
    const [value, setValue] = useState(() => {
        const first = evaluate(INITIAL_EXPRESSION, { width: INITIAL_WIDTH, signed: false });
        return first.ok && first.kind === 'int' ? first.value : 0n;
    });
    // The real result behind `value`, or null when the expression was integral.
    // DEC shows it in full; the other bases show `value`, truncated toward zero.
    const [real, setReal] = useState<number | null>(null);
    const [error, setError] = useState('');

    const apply = (nextExpression: string, nextWidth: CalcWidth, nextSigned: boolean) => {
        setExpression(nextExpression);
        setWidth(nextWidth);
        setSigned(nextSigned);
        if (!nextExpression.trim()) {
            setError('');
            setValue(prev => truncate(prev, nextWidth));
            return;
        }
        const result = evaluate(nextExpression, { width: nextWidth, signed: nextSigned });
        if (result.ok) {
            setValue(result.kind === 'real' ? realToBigInt(result.value) : result.value);
            setReal(result.kind === 'real' ? result.value : null);
            setError('');
        } else {
            // Keep the last good value visible, wrapped to the current width.
            setValue(prev => truncate(prev, nextWidth));
            setError(result.error);
        }
    };

    const onToggleBit = (index: number) => {
        apply(toHexLiteral(toggleBit(value, width, index), width), width, signed);
    };

    const bits = bitsOf(value, width);
    const inputClass =
        'h-8 px-2 rounded border border-gh-line dark:border-line-dark bg-white dark:bg-page-dark text-sm text-ink dark:text-ink-dark focus:outline-none focus:border-accent';

    return (
        <div className="flex flex-col gap-3 pt-2">
            <div className="flex flex-wrap items-center gap-2">
                <input
                    type="text"
                    value={expression}
                    onChange={e => apply(e.target.value, width, signed)}
                    spellCheck={false}
                    placeholder={tr('devTools.eG0xFF40b1010')}
                    aria-label={tr('devTools.expression')}
                    data-testid="calc-expression"
                    className={`${inputClass} flex-1 min-w-[200px] font-mono`}
                />
                <label className="flex items-center gap-1 text-[11px] text-gh-ink-soft dark:text-ink-dark-faint">
                    {tr('devTools.width')}
                    <select
                        value={width}
                        onChange={e => apply(expression, Number(e.target.value) as CalcWidth, signed)}
                        aria-label={tr('devTools.width')}
                        data-testid="calc-width"
                        className={inputClass}
                    >
                        {CALC_WIDTHS.map(w => (
                            <option key={w} value={w}>
                                {tr('devTools.countBit', { count: w })}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="flex items-center gap-1 text-[11px] text-gh-ink-soft dark:text-ink-dark-faint">
                    <input
                        type="checkbox"
                        checked={signed}
                        onChange={e => apply(expression, width, e.target.checked)}
                        aria-label={tr('devTools.signed')}
                        data-testid="calc-signed"
                    />
                    {tr('devTools.signed')}
                </label>
            </div>

            {error && (
                <p className="text-xs text-gh-danger dark:text-[#f85149]" data-testid="calc-error">
                    {error}
                </p>
            )}

            <div className="flex flex-col gap-1">
                {READOUTS.map(({ base, label }) => {
                    const text =
                        base === 'dec' && real !== null
                            ? formatReal(real)
                            : formatValue(value, width, signed, base);
                    const shown = base === 'bin' ? formatBinaryGrouped(value, width) : text;
                    return (
                        <div key={base} className="flex items-center gap-2">
                            <span className="w-8 flex-shrink-0 text-[10px] uppercase text-gh-ink-soft dark:text-ink-dark-faint">
                                {label}
                            </span>
                            <code
                                className="flex-1 min-w-0 px-2 py-1 rounded bg-gh-panel dark:bg-panel-dark text-xs font-mono text-ink dark:text-ink-dark break-all"
                                data-testid={`calc-readout-${base}`}
                            >
                                {shown}
                            </code>
                            <CopyButton
                                text={text}
                                label={tr('devTools.copyLabelValue', { label })}
                                testId={`calc-copy-${base}`}
                            />
                        </div>
                    );
                })}
            </div>

            {real !== null && !Number.isInteger(real) && (
                <p
                    className="text-[11px] text-gh-ink-soft dark:text-ink-dark-faint"
                    data-testid="calc-truncation-note"
                >
                    {tr('devTools.bitViewsTruncatedFromReal', { real: formatReal(real) })}
                </p>
            )}

            <div className="flex flex-wrap gap-x-3 gap-y-2" data-testid="calc-bit-grid">
                {/* Nibbles, most-significant first, so the grid reads like the BIN readout. */}
                {Array.from({ length: width / 4 }, (_, nibble) => {
                    const high = width - nibble * 4 - 1;
                    return (
                        <div key={high} className="flex flex-col items-center gap-0.5">
                            <div className="flex gap-0.5">
                                {[0, 1, 2, 3].map(offset => {
                                    const index = high - offset;
                                    const on = bits[index];
                                    return (
                                        <button
                                            key={index}
                                            type="button"
                                            onClick={() => onToggleBit(index)}
                                            aria-label={tr('devTools.bitIndex', { index })}
                                            aria-pressed={on}
                                            data-testid={`calc-bit-${index}`}
                                            className={`w-5 h-5 rounded-sm text-[11px] font-mono border ${
                                                on
                                                    ? 'bg-accent border-accent text-white'
                                                    : 'bg-white dark:bg-page-dark border-line dark:border-line-dark text-gh-ink-soft dark:text-ink-dark-faint'
                                            }`}
                                        >
                                            {on ? '1' : '0'}
                                        </button>
                                    );
                                })}
                            </div>
                            <span className="text-[9px] text-gh-ink-soft dark:text-ink-dark-faint">{high}</span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
