import { useState } from 'react';
import { ArrowUpCircle, ExternalLink, RefreshCw, Scale } from 'lucide-react';
import type { SystemVersionStatusDto } from '@tunesync/shared';
import tunesyncLogoSvg from '../assets/tunesync-logo.svg';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import { Button, Card, CardBody, CardHeader } from './ui';

export function AboutVersionSection({
  versionStatus,
  onVersionStatusChange,
  onNotify,
}: {
  versionStatus: SystemVersionStatusDto | null;
  onVersionStatusChange: (next: SystemVersionStatusDto) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [checking, setChecking] = useState(false);

  const handleCheckUpdates = async () => {
    setChecking(true);
    try {
      const next = await api.getSystemVersion(true);
      onVersionStatusChange(next);
      if (next.checkError) {
        onNotify(t('version.checkFailed'), true);
      } else if (next.hasUpdate && next.latestVersion) {
        onNotify(t('version.newVersionToast', { version: next.latestVersion }));
      } else {
        onNotify(t('version.alreadyLatestToast', { version: next.currentVersion }));
      }
    } catch {
      onNotify(t('version.checkFailed'), true);
    } finally {
      setChecking(false);
    }
  };

  const currentVersion = versionStatus?.currentVersion ?? '1.0.0-beta.6';
  const repoUrl = versionStatus?.repoUrl ?? 'https://github.com/listill/Tunesync';
  const releaseUrl = versionStatus?.releaseUrl ?? `${repoUrl}/releases`;
  const lastCheckedText = versionStatus?.checkedAt
    ? new Date(versionStatus.checkedAt).toLocaleString(locale)
    : null;

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader
          title={t('version.aboutTitle')}
          description={t('version.aboutDesc')}
          action={
            <Button
              variant="secondary"
              size="sm"
              loading={checking}
              onClick={() => void handleCheckUpdates()}
            >
              {!checking && <RefreshCw className="size-3.5" aria-hidden="true" />}
              {checking ? t('version.checking') : t('version.checkNow')}
            </Button>
          }
        />

        <CardBody className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-slate-50 dark:bg-zinc-950/60 border border-slate-200/80 dark:border-zinc-800">
            <div className="flex items-center gap-3.5 min-w-0">
              <img
                src={tunesyncLogoSvg}
                alt="Tunesync"
                className="size-11 shrink-0 select-none"
              />
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-base font-semibold tracking-tight text-slate-900 dark:text-zinc-100">
                    Tunesync
                  </span>
                  <span className="text-xs font-mono text-slate-600 dark:text-zinc-300 px-1.5 py-0.5 rounded-md bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-700/80">
                    v{currentVersion}
                  </span>
                  {versionStatus?.isPrerelease && (
                    <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400">
                      {t('version.prereleaseTag')}
                    </span>
                  )}
                </div>
                {lastCheckedText && (
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    {t('version.lastChecked', { time: lastCheckedText })}
                  </p>
                )}
              </div>
            </div>

            <div className="flex items-center gap-3 shrink-0 flex-wrap">
              {versionStatus?.hasUpdate && versionStatus.latestVersion ? (
                <a
                  href={releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium transition-colors"
                >
                  <ArrowUpCircle className="size-3.5" aria-hidden="true" />
                  <span>{t('version.updateAvailable', { version: versionStatus.latestVersion })}</span>
                  <ExternalLink className="size-3 opacity-80" aria-hidden="true" />
                </a>
              ) : versionStatus && !versionStatus.checkError ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                  <span className="size-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
                  <span>{t('version.upToDate')}</span>
                </span>
              ) : null}

              <a
                href={releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-slate-50 dark:hover:bg-zinc-800 text-xs font-medium text-slate-700 dark:text-zinc-200 transition-colors"
              >
                <span>{t('version.viewRelease')}</span>
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            </div>
          </div>

          {versionStatus?.checkError && (
            <p className="flex items-center gap-2 text-xs text-amber-600 dark:text-amber-400 px-1">
              <span className="size-1.5 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
              <span>{t('version.checkFailed')}</span>
            </p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title={
            <span className="inline-flex items-center gap-2">
              <Scale className="size-4 text-slate-600 dark:text-zinc-400" aria-hidden="true" />
              <span>{t('version.copyrightTitle')}</span>
            </span>
          }
        />
        <CardBody className="space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap text-xs font-medium text-slate-800 dark:text-zinc-200">
            <span>{t('version.copyrightLine')}</span>
            <a
              href={`${repoUrl}/blob/main/LICENSE`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline font-mono"
            >
              <span>AGPL-3.0</span>
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </div>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
            {t('version.disclaimerText')}
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
