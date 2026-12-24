/**
 * RunCode — the "Run code" button under a diagram or SVG that holds code.
 *
 * CoC always draws such a picture without its code. Pressing the button shows a warning; only confirming it runs the
 * code, in a closed-off frame that takes the picture's place. The answer covers this one picture with exactly this
 * text and is kept nowhere: new text or a closed page asks again.
 */
import { useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { isDarkTheme } from '../../../shared/mermaidLoader';
import { tr } from '../../../i18n';
import { Button } from '../../ui/Button';
import { cn } from '../../ui/cn';
import { hasCode, runCodeFrameHtml, type RunCodeKind } from './runCodeFrame';

const MIN_FRAME_HEIGHT = 160;
/** Share of the window's height. */
const MAX_FRAME_HEIGHT = 0.7;

export interface RunCodeProps {
    kind: RunCodeKind;
    source: string;
    /** The element that shows the picture without its code; hidden while the code runs. */
    picture: () => HTMLElement | null;
    /** Let the frame fill a flex column instead of taking the picture's height. */
    fill?: boolean;
}

type Step = { name: 'offer' } | { name: 'warning' } | { name: 'running'; html: string; height: number };

export function RunCode(props: RunCodeProps) {
    // Keyed by the text, so an answer never carries over to a changed picture.
    return hasCode(props.kind, props.source) ? <RunCodePanel key={props.source} {...props} /> : null;
}

function RunCodePanel({ kind, source, picture, fill }: RunCodeProps) {
    const [step, setStep] = useState<Step>({ name: 'offer' });
    const cancelRef = useRef<HTMLDivElement>(null);
    const pictureRef = useRef(picture);
    pictureRef.current = picture;
    const running = step.name === 'running';

    useEffect(() => {
        if (!running) return undefined;
        const element = pictureRef.current();
        if (element) element.hidden = true;
        return () => { if (element) element.hidden = false; };
    }, [running]);

    // Enter must not confirm, so the focus goes to Cancel.
    useEffect(() => {
        if (step.name === 'warning') cancelRef.current?.querySelector('button')?.focus();
    }, [step.name]);

    const run = () => {
        const height = pictureRef.current()?.offsetHeight ?? 0;
        setStep({
            name: 'running',
            height: Math.max(MIN_FRAME_HEIGHT, Math.min(height, window.innerHeight * MAX_FRAME_HEIGHT)),
            html: runCodeFrameHtml(kind, source, {
                dark: isDarkTheme(),
                failed: message => tr('shared.runCodeFailed', { message }),
            }),
        });
    };

    const diagram = kind === 'mermaid';
    return (
        <div
            className={cn('text-xs text-[#1e1e1e] dark:text-[#cccccc]', fill && running && 'flex min-h-0 flex-1 flex-col')}
            data-testid="run-code"
            onClick={event => event.stopPropagation()}
        >
            {step.name === 'running' && (
                <iframe
                    // `allow-same-origin` must never be added: it would let the code act as CoC's page.
                    sandbox="allow-scripts"
                    srcDoc={step.html}
                    title={tr('shared.runCode')}
                    className={cn('block w-full border-0', fill && 'min-h-0 flex-1')}
                    style={fill ? undefined : { height: step.height }}
                    data-testid="run-code-frame"
                />
            )}
            {step.name === 'warning' ? (
                <div
                    role="alertdialog"
                    aria-label={tr('shared.runCode')}
                    className="space-y-2 border-t border-[#e0e0e0] bg-[#fff8e5] px-3 py-2 dark:border-[#474749] dark:bg-[#3a3322]"
                    data-testid="run-code-warning"
                >
                    <p className="m-0">{tr(diagram ? 'shared.runCodeDiagramWarning' : 'shared.runCodePictureWarning')}</p>
                    <div className="flex justify-end gap-2" ref={cancelRef}>
                        <Button size="sm" variant="secondary" data-testid="run-code-cancel" onClick={() => setStep({ name: 'offer' })}>
                            {tr('common.cancel')}
                        </Button>
                        <Button size="sm" variant="danger" data-testid="run-code-confirm" onClick={run}>{tr('shared.runCode')}</Button>
                    </div>
                </div>
            ) : (
                <div className="flex items-center justify-between gap-2 border-t border-[#e0e0e0] bg-[#f8f8f8] px-3 py-1.5 dark:border-[#474749] dark:bg-[#252526]">
                    <span>{running ? tr('shared.runCodeRunning') : tr(diagram ? 'shared.runCodeDiagram' : 'shared.runCodePicture')}</span>
                    <Button
                        size="sm"
                        variant="secondary"
                        className="shrink-0"
                        data-testid={running ? 'run-code-stop' : 'run-code-button'}
                        onClick={() => setStep(running ? { name: 'offer' } : { name: 'warning' })}
                    >
                        {tr(running ? 'shared.runCodeStop' : 'shared.runCode')}
                    </Button>
                </div>
            )}
        </div>
    );
}

const mounted = new Map<HTMLElement, Root>();

/**
 * Puts the button after `picture` in markup that React doesn't own (rendered markdown). Does nothing when the source
 * holds no code. Whoever replaces or drops that markup then calls `releaseRunCode`.
 */
export function mountRunCode(picture: HTMLElement, kind: RunCodeKind, source: string): void {
    if (!hasCode(kind, source)) return;
    const slot = document.createElement('div');
    picture.after(slot);
    const root = createRoot(slot);
    root.render(<RunCode kind={kind} source={source} picture={() => picture} />);
    mounted.set(slot, root);
}

/** Frees the buttons whose markup has left the page. */
export function releaseRunCode(): void {
    for (const [slot, root] of mounted) {
        if (slot.isConnected) continue;
        mounted.delete(slot);
        // React refuses to unmount a root while it is rendering another.
        setTimeout(() => root.unmount(), 0);
    }
}
