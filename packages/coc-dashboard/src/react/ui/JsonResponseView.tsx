/** JsonResponseView — renders parsed JSON with an interactive collapsible tree. */
import React, { useMemo } from 'react';
import JsonView from '@uiw/react-json-view';
import { darkTheme } from '@uiw/react-json-view/dark';
import { lightTheme } from '@uiw/react-json-view/light';

interface JsonResponseViewProps {
    content: string;
}

function useIsDark(): boolean {
    // ThemeProvider toggles the `dark` class on <html> — read it directly.
    return document.documentElement.classList.contains('dark');
}

export function JsonResponseView({ content }: JsonResponseViewProps) {
    const parsed = useMemo(() => {
        try { return JSON.parse(content.trim()); } catch { return null; }
    }, [content]);

    const isDark = useIsDark();

    if (parsed === null) return null;

    return (
        <div className="json-response-view rounded border border-line dark:border-line-dark bg-[#ffffff] dark:bg-page-dark overflow-auto max-h-[600px] p-3 font-mono text-xs">
            <JsonView
                value={parsed}
                collapsed={3}
                enableClipboard={true}
                displayDataTypes={false}
                shortenTextAfterLength={0}
                style={{
                    ...(isDark ? darkTheme : lightTheme),
                    backgroundColor: 'transparent',
                }}
            />
        </div>
    );
}
