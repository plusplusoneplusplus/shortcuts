import { QuickSwitcherDialog } from '../../layout/quick-switcher/QuickSwitcher';
import { NEW_GLOBAL_CHAT_HASH } from './projectsModel';

/** Keep #search deep links on the same app-wide palette as Ctrl/Cmd+K. */
export function SearchView() {
    return <QuickSwitcherDialog onClose={() => { window.location.hash = NEW_GLOBAL_CHAT_HASH; }} />;
}
