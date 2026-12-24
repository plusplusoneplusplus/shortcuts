/**
 * CronCard — check a 5-field cron expression with the server's own validator, so this card, the schedule form and
 * the API all give the same answer.
 */

import { useState } from 'react';
import { CopyButton } from './CopyButton';
import { cardBodyClass, errorClass, inputClass, mutedClass, readoutClass } from './styles';
import { getSpaCocClient } from '../../api/cocClient';
import { useCronCheck } from '../schedules/useCronCheck';
import { tr } from '../../../i18n';

const EXAMPLES = ['0 9 * * 1-5', '*/15 * * * *', '30 3 1 * *'];

export function CronCard() {
    const [text, setText] = useState(EXAMPLES[0]!);
    const result = useCronCheck(getSpaCocClient(), text, true);
    const nextRun = result.state === 'ok' && result.nextRun
        ? new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' }).format(new Date(result.nextRun))
        : '';

    return (
        <div className={cardBodyClass}>
            <div className="flex flex-wrap items-center gap-2">
                <input
                    type="text"
                    value={text}
                    onChange={e => setText(e.target.value)}
                    spellCheck={false}
                    placeholder={tr('devTools.minuteHourDayOfMonthMonth')}
                    aria-label={tr('devTools.cronExpression')}
                    data-testid="cron-input"
                    className={`${inputClass} flex-1 min-w-[220px] font-mono`}
                />
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <span className={mutedClass}>{tr('devTools.examples')}</span>
                {EXAMPLES.map(example => (
                    <button
                        key={example}
                        type="button"
                        onClick={() => setText(example)}
                        data-testid={`cron-example-${example.replace(/[^a-z0-9]+/gi, '-')}`}
                        className={`${inputClass} h-6 px-1.5 text-[11px] font-mono cursor-pointer`}
                    >
                        {example}
                    </button>
                ))}
            </div>

            {result.state === 'invalid' && (
                <p className={errorClass} data-testid="cron-error">
                    {result.error}
                </p>
            )}
            {result.state === 'failed' && (
                <p className={errorClass} data-testid="cron-error">
                    {tr('schedules.cronCheckUnavailable')}
                </p>
            )}
            {result.state === 'ok' && (
                <>
                    <div className="flex items-center gap-2">
                        <code className={readoutClass} data-testid="cron-description">
                            {result.text}
                        </code>
                        <CopyButton
                            text={result.text}
                            label={tr('devTools.copyCronDescription')}
                            testId="cron-copy-description"
                        />
                    </div>
                    {nextRun && (
                        <div className="flex flex-col gap-1" data-testid="cron-runs">
                            <span className={mutedClass}>{tr('devTools.nextRunLocalTime')}</span>
                            <code className={readoutClass} data-testid="cron-run-0">{nextRun}</code>
                        </div>
                    )}
                </>
            )}

            <p className={mutedClass}>
                {tr('devTools.fiveFieldsOnlySecondsAndQuartz')}
            </p>
        </div>
    );
}
