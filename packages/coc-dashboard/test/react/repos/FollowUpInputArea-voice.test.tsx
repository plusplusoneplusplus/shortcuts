/**
 * The composer mic button must stay visible at every toolbar width whenever
 * voice dictation is enabled, including tight panes that collapse the other
 * tools into the ⋯ overflow menu.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React, { createRef } from 'react';

const { voice, width } = vi.hoisted(() => ({
    voice: { enabled: true },
    width: { value: 300 },
}));

vi.mock('../../../src/react/shared/RichTextInput', async () => {
    const R = await import('react');
    return {
        RichTextInput: R.forwardRef((props: any, ref: any) => {
            R.useImperativeHandle(ref, () => ({ getValue: () => '', setValue: () => {}, focus: () => {} }), []);
            return R.createElement('div', { 'data-testid': props['data-testid'] });
        }),
    };
});

vi.mock('../../../src/react/utils/config', () => ({
    getFeatureValue: () => false,
    isBrowserControlEnabled: () => false,
    isComposerWordHintEnabled: () => false,
    isVoiceDictationEnabled: () => voice.enabled,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    isRalphEnabled: () => false,
    isSessionContextAttachmentsEnabled: () => false,
    getPrewarmDebounceMs: () => 500,
    getWarmClientTtlMs: () => 300000,
}));

vi.mock('../../../src/react/features/chat/hooks/useContainerWidth', () => ({
    useContainerWidth: () => {
        const w = width.value;
        return { width: w, tier: w >= 820 ? 'wide' : w >= 640 ? 'medium' : 'narrow', isWide: w >= 820, isMedium: w >= 640 && w < 820, isNarrow: w < 640 };
    },
}));

vi.mock('../../../src/react/api/cocClient', () => {
    const client = () => ({
        request: vi.fn().mockResolvedValue({ features: {} }),
        processes: { patchMetadata: vi.fn().mockResolvedValue({ process: { metadata: {} } }) },
        sentinelTodos: { get: vi.fn(), jobs: { list: vi.fn().mockResolvedValue({ jobs: [] }) } },
        preferences: { getLlmToolsConfig: vi.fn().mockResolvedValue({ tools: [], disabledLlmTools: [], conversationRetrievalAvailable: false }) },
    });
    return { getCocClientFor: client, getSpaCocClient: client };
});

import { FollowUpInputArea } from '../../../src/react/features/chat/FollowUpInputArea';
import type { FollowUpInputAreaProps } from '../../../src/react/features/chat/FollowUpInputArea';
import type { RichTextInputHandle } from '../../../src/react/shared/RichTextInput';

function makeProps(): FollowUpInputAreaProps {
    return {
        richTextRef: createRef<RichTextInputHandle>(),
        inputDisabled: false,
        sending: false,
        isActiveGeneration: false,
        isCancelling: false,
        error: null,
        resumeFeedback: null,
        suggestions: [],
        followUpInput: '',
        setFollowUpInput: vi.fn(),
        selectedMode: 'ask',
        setSelectedMode: vi.fn(),
        onSend: vi.fn().mockResolvedValue(undefined),
        onRetry: vi.fn(),
        skills: [],
        attachments: [],
        onAttachmentPaste: vi.fn(),
        onAttachmentRemove: vi.fn(),
        onAttachmentFiles: vi.fn(),
        attachmentError: null,
        attachedContext: [],
        onRemoveAttachedContext: vi.fn(),
        onAttachSessionContext: vi.fn(),
        workspaceId: 'ws-1',
        currentProcessId: 'current-process',
        task: null,
        slashCommands: {
            handleInputChange: vi.fn(),
            handleKeyDown: vi.fn(() => false),
            selectSkill: vi.fn(),
            dismissMenu: vi.fn(),
            menuVisible: false,
            menuFilter: '',
            filteredSkills: [],
            highlightIndex: 0,
        },
    };
}

describe('FollowUpInputArea mic button', () => {
    beforeEach(() => {
        voice.enabled = true;
        width.value = 300;
        Element.prototype.scrollIntoView = vi.fn();
    });

    it.each([300, 500, 700, 1000])('shows the mic at a %ipx toolbar when dictation is on', (w) => {
        width.value = w;
        render(<FollowUpInputArea {...makeProps()} />);
        expect(screen.getByTestId('follow-up-voice-btn')).toBeTruthy();
    });

    it('keeps the mic inline in a tight toolbar that uses the overflow menu', () => {
        width.value = 500;
        render(<FollowUpInputArea {...makeProps()} />);
        expect(screen.getByTestId('chat-toolbar-overflow')).toBeTruthy();
        expect(screen.queryByTestId('follow-up-attach-btn')).toBeNull();
        expect(screen.getByTestId('follow-up-voice-btn')).toBeTruthy();
    });

    it('hides the mic when dictation is off', () => {
        voice.enabled = false;
        render(<FollowUpInputArea {...makeProps()} />);
        expect(screen.queryByTestId('follow-up-voice-btn')).toBeNull();
    });
});
