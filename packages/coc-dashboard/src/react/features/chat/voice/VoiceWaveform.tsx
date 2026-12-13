/**
 * VoiceWaveform — the live microphone level strip shown beside the composer
 * mic while dictating. A dotted line before speech, then bars that scroll in
 * from the right with the level. Frozen and dimmed once recording stops and
 * the last phrase is transcribing. Only this component re-renders per chunk.
 */

import { useEffect, useState } from 'react';
import { cn } from '../../../ui';

/** Bars in the strip; with 4 px per bar the strip is 148 px wide. */
export const WAVEFORM_BARS = 37;
const STEP = 4;
const HEIGHT = 18;

/** Append new bar heights, keeping the newest `WAVEFORM_BARS`. */
export function pushLevels(prev: number[], levels: number[]): number[] {
    const next = prev.concat(levels);
    return next.length > WAVEFORM_BARS ? next.slice(next.length - WAVEFORM_BARS) : next;
}

export interface VoiceWaveformProps {
    /** Subscribe to bar heights (0-1); returns the unsubscribe. */
    subscribe: (listener: (levels: number[]) => void) => () => void;
    /** Recording ended: stop scrolling and dim. */
    frozen?: boolean;
    testIdPrefix: string;
}

export function VoiceWaveform({ subscribe, frozen, testIdPrefix }: VoiceWaveformProps) {
    const [bars, setBars] = useState<number[]>(() => new Array(WAVEFORM_BARS).fill(0));
    useEffect(() => {
        if (frozen) return;
        return subscribe(levels => setBars(prev => pushLevels(prev, levels)));
    }, [subscribe, frozen]);
    const width = WAVEFORM_BARS * STEP;
    return (
        // Right-aligned and clipped so a tight toolbar shrinks it from the
        // left, keeping the newest bars beside the mic; at zero width it is gone.
        <span
            aria-hidden="true"
            className={cn(
                'shrink min-w-0 overflow-hidden flex justify-end items-center h-[22px] mr-0.5 text-[#5a5a5a] dark:text-[#a0a0a0] transition-opacity',
                frozen && 'opacity-35',
            )}
            style={{ width }}
            data-testid={`${testIdPrefix}-voice-waveform`}
            data-frozen={frozen ? 'true' : undefined}
        >
            <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} className="shrink-0 block">
                {bars.map((level, i) => {
                    const x = i * STEP + 1.5;
                    if (level <= 0) return <circle key={i} cx={x} cy={HEIGHT / 2} r={0.9} fill="currentColor" opacity={0.55} data-bar="dot" />;
                    const h = Math.max(3, level * HEIGHT);
                    return <rect key={i} x={x - 0.9} y={(HEIGHT - h) / 2} width={1.8} height={h} rx={0.9} fill="currentColor" data-bar="bar" />;
                })}
            </svg>
        </span>
    );
}
