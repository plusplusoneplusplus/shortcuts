import { useEffect, useRef, useState } from 'react';
import type { SkillFileResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { getSkillFileEntries, SkillVersionBadge } from '../../shared/SkillMetadata';
import { AgentSkillsIcons as I } from './agent-skills-icons';
import type { Skill } from './skills-ui-model';
import { tr } from '../../../i18n';

export interface SkillFilePreviewProps {
    workspaceId: string;
    skill: Skill;
    detail: Skill | null;
    detailLoading: boolean;
    detailError: string | null;
    isOpen: boolean;
    sourceLabel: string;
    loadFile: (skillName: string, relativePath: string) => Promise<SkillFileResponse>;
}

export function SkillFilePreview({
    workspaceId,
    skill,
    detail,
    detailLoading,
    detailError,
    isOpen,
    sourceLabel,
    loadFile,
}: SkillFilePreviewProps) {
    const effectiveDetail = detail?.name === skill.name ? detail : skill;
    const fileEntries = getSkillFileEntries(effectiveDetail);
    const triggers = effectiveDetail.variables ?? [];
    const [selectedFile, setSelectedFile] = useState<string | null>(null);
    const [fileContent, setFileContent] = useState<string | null>(null);
    const [fileLoading, setFileLoading] = useState(false);
    const [fileError, setFileError] = useState<string | null>(null);
    const requestGeneration = useRef(0);

    useEffect(() => {
        requestGeneration.current += 1;
        setSelectedFile(null);
        setFileContent(null);
        setFileLoading(false);
        setFileError(null);
        return () => {
            requestGeneration.current += 1;
        };
    }, [isOpen, skill.name, workspaceId]);

    const closeFile = () => {
        requestGeneration.current += 1;
        setSelectedFile(null);
        setFileContent(null);
        setFileLoading(false);
        setFileError(null);
    };

    const selectFile = async (relativePath: string) => {
        if (selectedFile === relativePath) {
            closeFile();
            return;
        }
        const generation = ++requestGeneration.current;
        setSelectedFile(relativePath);
        setFileContent(null);
        setFileError(null);
        setFileLoading(true);
        try {
            const response = await loadFile(skill.name, relativePath);
            if (generation !== requestGeneration.current) {return;}
            setFileContent(response.content);
        } catch (error) {
            if (generation !== requestGeneration.current) {return;}
            setFileError(getSpaCocClientErrorMessage(error, tr('skills.failedToReadFile')));
        } finally {
            if (generation === requestGeneration.current) {setFileLoading(false);}
        }
    };

    if (!isOpen) {return null;}

    return (
        <div className="ask-skill-detail" data-testid="skill-detail-panel">
            <div>
                <h5>{tr('skills.description')}</h5>
                <p>{detailLoading ? tr('common.loading') : (effectiveDetail.description ?? tr('skills.noDescription'))}</p>
                {detailError && (
                    <p style={{ color: 'var(--ask-danger)' }} data-testid="skill-detail-error">{detailError}</p>
                )}

                <h5>{tr('skills.triggers')}</h5>
                <div className="ask-triggers">
                    {triggers.length > 0 ? triggers.map(trigger => (
                        <span key={trigger} className="ask-trigger-pill">/{trigger}</span>
                    )) : (
                        <span style={{ color: 'var(--ask-text-3)', fontSize: 12 }}>{tr('skills.noneDeclared')}</span>
                    )}
                </div>

                {effectiveDetail.output && effectiveDetail.output.length > 0 && (
                    <>
                        <h5>{tr('skills.output')}</h5>
                        <div className="ask-triggers">
                            {effectiveDetail.output.map(output => (
                                <span key={output} className="ask-trigger-pill">{output}</span>
                            ))}
                        </div>
                    </>
                )}

                {selectedFile ? (
                    <>
                        <div className="ask-file-viewer-header">
                            <h5>{selectedFile}</h5>
                            <button type="button" className="ask-btn ask-sm ask-ghost" onClick={closeFile} data-testid="skill-file-close">
                                {tr('skills.backToSkillMd')}
                            </button>
                        </div>
                        {fileLoading ? (
                            <pre className="ask-codeblock">{tr('common.loading')}</pre>
                        ) : fileError ? (
                            <pre className="ask-codeblock" style={{ color: 'var(--ask-danger)' }} data-testid="skill-file-error">{fileError}</pre>
                        ) : (
                            <pre className="ask-codeblock" data-testid="skill-file-content">{fileContent}</pre>
                        )}
                    </>
                ) : effectiveDetail.promptBody ? (
                    <>
                        <h5>{tr('skills.skillBodySkillMdPreview')}</h5>
                        <pre className="ask-codeblock">{effectiveDetail.promptBody}</pre>
                    </>
                ) : null}
            </div>

            <aside className="ask-aside">
                <h5>{tr('skills.metadata')}</h5>
                <div className="ask-row">
                    <span className="ask-k">{tr('skills.source')}</span>
                    <span className="ask-v">{sourceLabel}</span>
                </div>
                {effectiveDetail.version && (
                    <div className="ask-row">
                        <span className="ask-k">{tr('skills.version')}</span>
                        <SkillVersionBadge version={effectiveDetail.version} className="ask-v" testId="skill-detail-version" />
                    </div>
                )}
                {fileEntries.length > 0 && (
                    <div className="ask-row">
                        <span className="ask-k">{tr('skills.files')}</span>
                        <span className="ask-v">{fileEntries.length}</span>
                    </div>
                )}
                {effectiveDetail.relativePath && (
                    <div className="ask-row">
                        <span className="ask-k">{tr('skills.path')}</span>
                        <span className="ask-v">{effectiveDetail.relativePath}</span>
                    </div>
                )}

                {fileEntries.length > 0 && (
                    <>
                        <h5 style={{ marginTop: 18 }}>{tr('skills.files')}</h5>
                        <div className="ask-file-list">
                            {fileEntries.map(entry => (
                                <button
                                    key={entry.relativePath}
                                    type="button"
                                    className={`ask-file-row ${selectedFile === entry.relativePath ? 'is-active' : ''}`}
                                    onClick={() => void selectFile(entry.relativePath)}
                                    title={tr('skills.viewRelativePath', { relativePath: entry.relativePath })}
                                    data-testid={`skill-file-row-${entry.relativePath}`}
                                >
                                    <I.file className="ask-icon ask-ico" />
                                    <span>{entry.name}</span>
                                </button>
                            ))}
                        </div>
                    </>
                )}
            </aside>
        </div>
    );
}
