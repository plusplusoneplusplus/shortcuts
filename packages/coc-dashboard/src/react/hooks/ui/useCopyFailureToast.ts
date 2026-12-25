import { useEffect } from 'react';
import { tr } from '../../../i18n';
import { COPY_FAILED_EVENT } from '../../utils/format';

/** Shows one small error whenever a copy button could not copy (see `copyText`). */
export function useCopyFailureToast(addToast: (message: string, type?: 'error') => void): void {
    useEffect(() => {
        const onFailed = () => addToast(tr('ui.couldNotCopyToClipboard'), 'error');
        window.addEventListener(COPY_FAILED_EVENT, onFailed);
        return () => window.removeEventListener(COPY_FAILED_EVENT, onFailed);
    }, [addToast]);
}
