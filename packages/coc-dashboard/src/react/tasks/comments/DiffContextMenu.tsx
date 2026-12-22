/** DiffContextMenu — portal-based right-click context menu for diff viewers. */

import { ContextMenu } from './ContextMenu';
import { tr } from '../../../i18n';

export interface DiffContextMenuProps {
    visible: boolean;
    position: { x: number; y: number };
    onAddComment: () => void;
    onClose: () => void;
    onAskAI?: () => void;
    onCopyAsContext?: () => void;
}

export function DiffContextMenu({ visible, position, onAddComment, onClose, onAskAI, onCopyAsContext }: DiffContextMenuProps) {
    if (!visible) return null;
    const items = [
        { label: tr('tasks.addComment'), icon: '💬', onClick: onAddComment },
        ...(onAskAI ? [{ label: tr('tasks.askAi'), icon: '🤖', onClick: onAskAI }] : []),
        ...(onCopyAsContext ? [{ label: tr('tasks.copyAsContext'), icon: '📋', onClick: onCopyAsContext }] : []),
    ];
    return (
        <ContextMenu
            position={position}
            items={items}
            onClose={onClose}
        />
    );
}
