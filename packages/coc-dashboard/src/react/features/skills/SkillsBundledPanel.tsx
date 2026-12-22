/** SkillsBundledPanel — lists bundled skills available for global installation. */

import { useState, useEffect, useCallback } from 'react';
import { Button } from '../../ui';
import type { DiscoveredSkill, ScanSkillsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { useAdminServer } from '../../admin/adminTarget';
import { installSkills, listBundledSkills, scanSkills } from './skillExtensions';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export function SkillsBundledPanel() {
    const adminServer = useAdminServer();
    const [bundledSkills, setBundledSkills] = useState<DiscoveredSkill[]>([]);
    const [loading, setLoading] = useState(true);
    const [installing, setInstalling] = useState(false);
    const [selectedBundled, setSelectedBundled] = useState<Set<string>>(new Set());
    const [installSource, setInstallSource] = useState<'bundled' | 'github' | 'clawhub' | 'local'>('bundled');
    const [sourceInput, setSourceInput] = useState('');
    const [scanResult, setScanResult] = useState<ScanSkillsResponse | null>(null);
    const [scanning, setScanning] = useState(false);

    const loadBundled = useCallback(() => {
        setLoading(true);
        listBundledSkills(adminServer.client, '')
            .then(setBundledSkills)
            .catch(() => {})
            .finally(() => setLoading(false));
    }, [adminServer]);

    useEffect(() => { loadBundled(); }, [loadBundled]);

    const toggleBundled = useCallback((name: string) => {
        setSelectedBundled(prev => {
            const next = new Set(prev);
            if (next.has(name)) next.delete(name);
            else next.add(name);
            return next;
        });
    }, []);

    const handleInstallBundled = useCallback(async () => {
        const names = Array.from(selectedBundled);
        if (names.length === 0) return;
        setInstalling(true);
        try {
            await installSkills(adminServer.client, '', { source: 'bundled', skills: names, replace: true });
            setSelectedBundled(new Set());
            loadBundled();
        } catch {
            // ignore
        } finally {
            setInstalling(false);
        }
    }, [adminServer, selectedBundled, loadBundled]);

    const handleInstallAllBundled = useCallback(async () => {
        setInstalling(true);
        try {
            await installSkills(adminServer.client, '', { source: 'bundled', replace: true });
            loadBundled();
        } catch {
            // ignore
        } finally {
            setInstalling(false);
        }
    }, [adminServer, loadBundled]);

    const handleScanUrl = useCallback(async () => {
        if (!sourceInput.trim()) return;
        setScanning(true);
        setScanResult(null);
        try {
            const result = await scanSkills(adminServer.client, '', sourceInput);
            setScanResult(result);
        } catch {
            setScanResult({ success: false, error: tr('skills.scanFailed'), skills: [] });
        } finally {
            setScanning(false);
        }
    }, [adminServer, sourceInput]);

    const handleInstallFromUrl = useCallback(async () => {
        if (!scanResult?.skills?.length) return;
        setInstalling(true);
        try {
            await installSkills(adminServer.client, '', { url: sourceInput, skillsToInstall: scanResult.skills, replace: true });
            setScanResult(null);
            setSourceInput('');
            loadBundled();
        } catch {
            // ignore
        } finally {
            setInstalling(false);
        }
    }, [adminServer, scanResult, sourceInput, loadBundled]);

    if (loading) {
        return <div className="p-4 text-sm text-[#848484]">{tr('skills.loadingGallery')}</div>;
    }

    return (
        <div className="p-3 flex flex-col gap-4">
            <div className="flex items-center justify-end">
                <Button variant="ghost" size="sm" onClick={loadBundled} disabled={loading} title={tr('skills.refreshGallery')} data-testid="skills-gallery-refresh-btn">
                    <Tr k="skills.refresh" tags={{ span: <span className={loading ? 'inline-block animate-spin' : 'inline-block'} /> }} /></Button>
            </div>
            {/* Source toggle */}
            <div className="flex items-center gap-2">
                <button
                    className={`text-xs px-3 py-1.5 rounded ${installSource === 'bundled' ? 'bg-[#5b4bdb] text-white' : 'bg-[#f3f3f3] dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]'}`}
                    onClick={() => setInstallSource('bundled')}
                >
                    {tr('skills.builtInSkills2')}
                </button>
                <button
                    className={`text-xs px-3 py-1.5 rounded ${installSource === 'github' ? 'bg-[#5b4bdb] text-white' : 'bg-[#f3f3f3] dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]'}`}
                    onClick={() => { setInstallSource('github'); setScanResult(null); setSourceInput(''); }}
                >
                    {tr('skills.gitHubUrl')}
                </button>
                <button
                    className={`text-xs px-3 py-1.5 rounded ${installSource === 'clawhub' ? 'bg-[#5b4bdb] text-white' : 'bg-[#f3f3f3] dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]'}`}
                    onClick={() => { setInstallSource('clawhub'); setScanResult(null); setSourceInput(''); }}
                >
                    {tr('skills.clawHub')}
                </button>
                <button
                    className={`text-xs px-3 py-1.5 rounded ${installSource === 'local' ? 'bg-[#5b4bdb] text-white' : 'bg-[#f3f3f3] dark:bg-[#3c3c3c] text-[#1e1e1e] dark:text-[#cccccc]'}`}
                    onClick={() => { setInstallSource('local'); setScanResult(null); setSourceInput(''); }}
                >
                    {tr('skills.localPath')}
                </button>
            </div>

            {installSource === 'bundled' && (
                <div>
                    <div className="flex items-center justify-between mb-2">
                        <div className="text-xs text-[#848484]">{tr('skills.countSkillSAvailable', { count: bundledSkills.length })}</div>
                        <button
                            className="text-xs px-2 py-1 bg-[#5b4bdb] text-white rounded disabled:opacity-50"
                            disabled={installing}
                            onClick={handleInstallAllBundled}
                            data-testid="skills-install-all-btn"
                        >
                            {tr('skills.installAll')}
                        </button>
                    </div>
                    <ul className="flex flex-col gap-1.5">
                        {bundledSkills.map(skill => (
                            <li key={skill.name} className="flex items-center gap-2 px-3 py-2 border border-[#e0e0e0] dark:border-[#3c3c3c] rounded bg-white dark:bg-[#2d2d2d]" data-testid={`skills-bundled-item-${skill.name}`}>
                                <input
                                    type="checkbox"
                                    checked={selectedBundled.has(skill.name)}
                                    onChange={() => toggleBundled(skill.name)}
                                    className="accent-[#5b4bdb]"
                                />
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="text-sm text-[#1e1e1e] dark:text-[#cccccc]">{skill.name}</span>
                                        {skill.alreadyExists && (
                                            <span className="text-[10px] bg-[#e6f4ea] dark:bg-[#0d3f1f] text-[#137333] dark:text-[#81c995] px-1.5 py-0.5 rounded">
                                                {tr('skills.installed')}
                                            </span>
                                        )}
                                    </div>
                                    {skill.description && (
                                        <div className="text-xs text-[#616161] dark:text-[#999] truncate">{skill.description}</div>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                    {selectedBundled.size > 0 && (
                        <button
                            className="mt-2 text-xs px-3 py-1.5 bg-[#5b4bdb] text-white rounded disabled:opacity-50"
                            disabled={installing}
                            onClick={handleInstallBundled}
                        >
                            {tr('skills.installSelectedSize', { size: selectedBundled.size })}
                        </button>
                    )}
                </div>
            )}

            {(installSource === 'github' || installSource === 'clawhub' || installSource === 'local') && (
                <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                        <input
                            type="text"
                            value={sourceInput}
                            onChange={(e) => setSourceInput(e.target.value)}
                            placeholder={installSource === 'local' ? '/path/to/skills or ./my-skill' : installSource === 'clawhub' ? 'clawhub.ai/owner/skill-name' : 'https://github.com/user/repo'}
                            className="flex-1 text-sm px-2 py-1.5 border border-[#e0e0e0] dark:border-[#3c3c3c] rounded bg-white dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc]"
                        />
                        <button
                            className="text-xs px-3 py-1.5 bg-[#5b4bdb] text-white rounded disabled:opacity-50"
                            disabled={scanning || !sourceInput.trim()}
                            onClick={handleScanUrl}
                        >
                            {scanning ? tr('skills.scanning') : tr('skills.scan')}
                        </button>
                    </div>
                    {scanResult && !scanResult.success && (
                        <div className="text-xs text-[#f14c4c]">{scanResult.error || tr('skills.scanFailed')}</div>
                    )}
                    {scanResult && scanResult.skills.length > 0 && (
                        <div>
                            <div className="text-xs text-[#848484] mb-1">{tr('skills.foundCountSkillS', { count: scanResult.skills.length })}</div>
                            <ul className="flex flex-col gap-1">
                                {scanResult.skills.map(s => (
                                    <li key={s.name} className="text-sm text-[#1e1e1e] dark:text-[#cccccc] px-2 py-1 bg-[#f3f3f3] dark:bg-[#333] rounded">
                                        {s.name} {s.description && <span className="text-xs text-[#848484]">— {s.description}</span>}
                                    </li>
                                ))}
                            </ul>
                            <button
                                className="mt-2 text-xs px-3 py-1.5 bg-[#5b4bdb] text-white rounded disabled:opacity-50"
                                disabled={installing}
                                onClick={handleInstallFromUrl}
                            >
                                {tr('skills.installAll')}
                            </button>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
