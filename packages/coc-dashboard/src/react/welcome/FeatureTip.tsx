import { useState, useEffect } from 'react';
import { useApp } from '../contexts/AppContext';
import { cn } from '../ui/cn';
import { TIPS } from './tips';
import { SHOW_WELCOME_TUTORIAL } from '../featureFlags';
import { useOnboardingPreferences } from '../hooks/useOnboardingPreferences';
import { tr } from '../../i18n';

interface FeatureTipProps {
    tipId: string;
    className?: string;
}

export function FeatureTip({ tipId, className }: FeatureTipProps) {
    if (!SHOW_WELCOME_TUTORIAL) return null;
    const { state } = useApp();
    const { dismissTip } = useOnboardingPreferences();
    const [visible, setVisible] = useState(false);

    useEffect(() => {
        setVisible(true);
    }, []);

    const tip = TIPS[tipId];
    if (!tip) return null;
    if (state.dismissedTips.includes(tipId)) return null;

    return (
        <div
            data-testid={`feature-tip-${tipId}`}
            className={cn(
                'flex items-start gap-2 px-3 py-2 rounded-md',
                'bg-accent/10 dark:bg-accent/15',
                'border border-accent/20 dark:border-accent/30',
                'transition-opacity duration-300',
                visible ? 'opacity-100' : 'opacity-0',
                className,
            )}
        >
            <span className="text-accent text-base leading-none mt-0.5 shrink-0" aria-hidden="true">💡</span>

            <div className="flex-1 min-w-0">
                <span className="text-sm font-medium text-accent dark:text-accent-dark">{tip.title}</span>
                <span className="text-sm text-ink dark:text-ink-dark ml-1">{tip.body}</span>
            </div>

            <button
                onClick={() => { void dismissTip(tipId).catch(() => {}); }}
                className="tap-target shrink-0 text-ink-soft dark:text-ink-dark-faint hover:text-ink dark:hover:text-ink-dark text-base leading-none p-0.5"
                aria-label={tr('tasks.dismissTitleTip', { title: tip.title })}
                data-testid={`dismiss-tip-${tipId}`}
            >
                ×
            </button>
        </div>
    );
}
