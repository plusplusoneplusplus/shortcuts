/**
 * CopyButton — the small "Copy" affordance every Dev Tools card puts next to a readout.
 *
 * `copyText` never throws and says whether the copy worked; "Copied" shows only after it did. A clipboard-less
 * environment must never break the card — the readout stays selectable either way.
 */

import { useState } from 'react';
import { copyText } from '../../utils/format';
import { tr } from '../../../i18n';

export interface CopyButtonProps {
    text: string;
    label: string;
    testId: string;
}

export function CopyButton({ text, label, testId }: CopyButtonProps) {
    const [copied, setCopied] = useState(false);
    const onClick = () => {
        void copyText(text).then(ok => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
        });
    };
    return (
        <button
            type="button"
            onClick={onClick}
            aria-label={label}
            data-testid={testId}
            className="flex-shrink-0 px-1.5 py-0.5 rounded text-[10px] border border-[#e0e0e0] dark:border-[#3c3c3c] text-[#656d76] dark:text-[#999] hover:text-[#5b4bdb] hover:border-[#5b4bdb]"
        >
            {copied ? tr('common.copied') : tr('common.copy')}
        </button>
    );
}
