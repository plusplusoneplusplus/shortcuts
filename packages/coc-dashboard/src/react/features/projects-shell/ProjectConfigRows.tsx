/** Project settings > Advanced: save the project's settings as a file, or replace them with a file's. */

import { useRef, useState, type ReactNode } from 'react';
import type { Project } from '@plusplusoneplusplus/coc-api';
import { Button } from '../../ui';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { browserDownloadBlob } from '../canvas/hooks/useCanvasExport';
import { exportProject } from './projectConfigService';
import { ProjectImportDialog } from './ProjectImportDialog';
import type { ShellProject } from './projectsModel';
import { tr } from '../../../i18n';

/** A button that picks one JSON file. */
export function SettingsFileButton({ onFile, testId, children }: { onFile: (file: File) => void; testId: string; children: ReactNode }) {
    const input = useRef<HTMLInputElement>(null);
    return (
        <>
            <Button variant="secondary" size="sm" className="flex-none" onClick={() => input.current?.click()} data-testid={testId}>{children}</Button>
            <input ref={input} type="file" accept=".json,application/json" hidden data-testid={`${testId}-input`}
                onChange={e => {
                    const file = e.target.files?.[0];
                    // The same file can be picked again.
                    e.target.value = '';
                    if (file) onFile(file);
                }} />
        </>
    );
}

function ConfigRow({ label, sub, error, children }: { label: string; sub: string; error?: string | null; children: ReactNode }) {
    return (
        <div className="flex items-center justify-between gap-4 py-2 max-md:flex-wrap max-md:gap-y-2">
            <div className="min-w-0 max-md:min-w-[200px] max-md:flex-1">
                <div className="text-[13px] font-medium">{label}</div>
                {error
                    ? <div role="alert" className="mt-0.5 break-words text-[12px] text-[#dc2626] dark:text-[#f87171]">{error}</div>
                    : <div className="mt-0.5 text-[12px] text-ink-soft dark:text-ink-dark-soft">{sub}</div>}
            </div>
            {children}
        </div>
    );
}

export function ProjectConfigRows({ project, onImported }: { project: ShellProject; onImported: (project: Project) => void }) {
    const [error, setError] = useState<string | null>(null);
    const [exporting, setExporting] = useState(false);
    const [file, setFile] = useState<File | null>(null);
    const save = async () => {
        setExporting(true);
        setError(null);
        try {
            const { json, fileName } = await exportProject(project.workspaceId, project.baseUrl);
            browserDownloadBlob(new Blob([json], { type: 'application/json' }), fileName);
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotExportSettings')));
        }
        setExporting(false);
    };
    return (
        <div className="mt-2 border-t border-[#ececec] pt-2 dark:border-line-dark" data-testid="project-settings-config">
            <ConfigRow label={tr('projects.exportSettings')} sub={tr('projects.exportSettingsNote')} error={error}>
                <Button variant="secondary" size="sm" className="flex-none" loading={exporting} onClick={() => void save()} data-testid="project-settings-export">{tr('projects.export')}</Button>
            </ConfigRow>
            <ConfigRow label={tr('projects.importSettings')} sub={tr('projects.importSettingsNote')}>
                <SettingsFileButton onFile={setFile} testId="project-settings-import">{tr('projects.chooseFile')}</SettingsFileButton>
            </ConfigRow>
            {file && (
                <ProjectImportDialog file={file} project={project} onClose={() => setFile(null)}
                    onImported={next => { setFile(null); onImported(next); }} />
            )}
        </div>
    );
}
