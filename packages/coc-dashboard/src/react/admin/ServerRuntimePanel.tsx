/**
 * ServerRuntimePanel — the admin Server tab: runtime metadata, display-name save, and the rebuild-and-restart
 * lifecycle control.
 *
 * Restart state is owned by `useServerRuntime` in the host (the sidebar shares the same restart action). The
 * desktop-shell guard hides the restart row here because exit-75 restart has no supervisor in the Electron shell.
 */
import { Spinner } from '../ui';
import { AdminRow, SourceBadge } from './adminControls';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

export interface ServerRuntimePanelProps {
    config: any;
    resolved: any;
    versionInfo: { version: string; commit: string } | null;
    versionError?: string | null;
    desktopVersion?: string | null;
    desktopVersionError?: string | null;
    isDesktop: boolean;
    sources: Record<string, string>;
    isDefaultValue: (key: string) => boolean | undefined;
    serverName: string;
    serverNameDirty: boolean;
    serverNameSaving: boolean;
    setServerName: (value: string) => void;
    handleSaveServerName: () => void;
    restarting: boolean;
    restartStatus: string;
    handleRestart: () => void;
}

export function ServerRuntimePanel({
    config,
    resolved,
    versionInfo,
    versionError,
    desktopVersion,
    desktopVersionError,
    isDesktop,
    sources,
    isDefaultValue,
    serverName,
    serverNameDirty,
    serverNameSaving,
    setServerName,
    handleSaveServerName,
    restarting,
    restartStatus,
    handleRestart,
}: ServerRuntimePanelProps) {
    return (
        <>
            <section className="ar-card">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>{tr('admin.runtime')}</h3>
                        <p className="ar-card-desc">{tr('admin.liveInformationAboutThisServerProcess')}</p>
                    </div>
                    <div className="ar-badge-row">
                        <span className="ar-pill"><span className="ar-pill-dot" />{' '}{tr('admin.healthy')}</span>
                    </div>
                </header>
                <div className="ar-card-body">
                    {config?.configFilePath && (
                        <AdminRow name={tr('admin.configFile')}>
                            <code className="ar-code">{config.configFilePath}</code>
                        </AdminRow>
                    )}
                    <AdminRow name={tr('admin.listeningOn')} keywords={`port host address ${resolved.serve?.host ?? '127.0.0.1'}:${resolved.serve?.port ?? '4000'}`}>
                        <code className="ar-code">{resolved.serve?.host ?? '127.0.0.1'}:{resolved.serve?.port ?? '4000'}</code>
                    </AdminRow>
                    {resolved.serve?.dataDir && (
                        <AdminRow name={tr('admin.dataDirectory')} keywords="data dir folder path storage">
                            <code className="ar-code">{resolved.serve.dataDir}</code>
                        </AdminRow>
                    )}
                    {versionInfo && (
                        <AdminRow name={tr('admin.serverVersion')}>
                            <code className="ar-code">{versionInfo.version}</code>
                            {versionInfo.commit && (
                                <>
                                    <span className="ar-muted" style={{ fontSize: 12 }}>{tr('admin.commit')}</span>
                                    <code className="ar-code" title={versionInfo.commit}>{versionInfo.commit.slice(0, 7)}</code>
                                </>
                            )}
                        </AdminRow>
                    )}
                    {versionError && <AdminRow name={tr('admin.serverVersion')}><span className="ar-muted" title={versionError}>{tr('admin.unavailable2')}</span></AdminRow>}
                    {desktopVersion && <AdminRow name={tr('admin.desktopAppVersion')}><code className="ar-code">{desktopVersion}</code></AdminRow>}
                    {desktopVersionError && <AdminRow name={tr('admin.desktopAppVersion')}><span className="ar-muted" title={desktopVersionError}>{tr('admin.unavailable2')}</span></AdminRow>}
                </div>
            </section>

            <section className="ar-card">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>{tr('admin.displayName')}</h3>
                        <p className="ar-card-desc"><Tr k="admin.shortNameShownInTheDashboard" tags={{ code: <code className="ar-code" /> }} /></p>
                    </div>
                </header>
                <div className="ar-card-body">
                    <AdminRow name={tr('common.name')}>
                        <input
                            id="admin-server-name"
                            type="text"
                            maxLength={64}
                            placeholder={resolved.serve?.host ? tr('admin.autoHost', { host: resolved.serve.host }) : tr('admin.auto')}
                            value={serverName}
                            onChange={e => setServerName(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleSaveServerName();
                                }
                            }}
                            className="ar-input ar-long ar-mono"
                        />
                        <SourceBadge source={sources['serve.serverName']} isDefault={isDefaultValue('serve.serverName')} />
                        <button id="admin-server-name-save" type="button" className="ar-btn ar-btn-primary ar-btn-sm" onClick={handleSaveServerName} disabled={!serverNameDirty || serverNameSaving}>
                            {serverNameSaving && <Spinner size="sm" />}
                            {tr('common.save')}
                        </button>
                    </AdminRow>
                </div>
            </section>

            <section className="ar-card">
                <header className="ar-card-head">
                    <div className="min-w-0 flex-1">
                        <h3>{tr('admin.lifecycle')}</h3>
                        <p className="ar-card-desc">{tr('admin.rebuildAndRestartTheCoCServer')}</p>
                    </div>
                </header>
                <div className="ar-card-body">
                    {/* Hidden in the Electron desktop shell: exit-75 restart has no supervisor there, so the server
                        never comes back. Drop the whole row rather than leave an empty one. */}
                    {!isDesktop && (
                        <AdminRow
                            name={tr('admin.rebuildRestart')}
                            hint={tr('admin.runsNpmRebuildAndReLaunches')}
                        >
                            <button
                                id="admin-restart-btn"
                                type="button"
                                className="ar-btn ar-btn-secondary ar-btn-sm"
                                onClick={handleRestart}
                                disabled={restarting}
                            >
                                {restarting && <Spinner size="sm" />}
                                {restarting ? tr('admin.restarting') : tr('admin.rebuildRestart2')}
                            </button>
                            {restartStatus && <span id="admin-restart-status" className="ar-muted" style={{ fontSize: 12 }}>{restartStatus}</span>}
                        </AdminRow>
                    )}
                </div>
            </section>
        </>
    );
}
