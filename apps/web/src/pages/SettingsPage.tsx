import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Bell,
  Bot,
  Check,
  Clock,
  Cpu,
  DatabaseBackup,
  Download,
  Eye,
  EyeOff,
  FileJson,
  Info,
  KeyRound,
  Lock,
  LogOut,
  Plug,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Unlock,
  Upload,
  Webhook,
} from 'lucide-react';
import type {
  AiProviderMode,
  AiSettings,
  AuthStatusDto,
  BackupImportResultDto,
  MusicBrainzSettings,
  MusicBrainzTestResultDto,
  NotificationProvider,
  NotificationSettings,
  SystemVersionStatusDto,
  TunesyncBackupPayload,
  TunesyncEncryptedBackup,
} from '@tunesync/shared';
import musicBrainzSvg from '../assets/musicbrainz.svg';
import { api } from '../api';
import { AboutVersionSection } from '../components/AboutVersionSection';
import { HouseholdUsersCard } from '../components/HouseholdUsersCard';
import { AutoBackupSection } from '../components/AutoBackupSection';
import { McpSettingsSection } from '../components/McpSettingsSection';
import { localizeAlertMessage, useI18n } from '../lib/i18n';
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  FormField,
  Input,
  PageHeader,
  Pill,
  Select,
  Switch,
  cn,
} from '../components/ui';

interface Props {
  initialSettings: AiSettings | null;
  initialNotificationSettings: NotificationSettings | null;
  authStatus: AuthStatusDto | null;
  versionStatus: SystemVersionStatusDto | null;
  onVersionStatusChange: (next: SystemVersionStatusDto) => void;
  onAuthStatusChange: (status: AuthStatusDto) => void;
  onSaved: (saved: AiSettings) => void;
  onNotificationSaved: (saved: NotificationSettings) => void;
  onRefreshAll: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

const DEFAULT_NOTIF: NotificationSettings = {
  enabled: false,
  provider: 'webhook',
  webhookUrl: '',
  telegramBotToken: '',
  telegramChatId: '',
  hasTelegramBotToken: false,
  barkUrl: '',
  onSyncFinished: true,
  onlyNotifyWhenChanged: true,
  onAuthExpired: true,
  onSyncError: true,
  onMissingTracks: false,
  missingTrackWebhookUrl: '',
};

const DEFAULT_MUSICBRAINZ: MusicBrainzSettings = {
  enabled: false,
  enrichMissingIsrc: true,
  assistVersionClassification: true,
};

type SettingsTab = 'ai' | 'notifications' | 'mcp' | 'security' | 'backup' | 'auto-backup' | 'about';

const SETTINGS_TAB_STORAGE_KEY = 'tunesync_settings_tab';

export function SettingsPage({
  initialSettings,
  initialNotificationSettings,
  authStatus,
  versionStatus,
  onVersionStatusChange,
  onAuthStatusChange,
  onSaved,
  onNotificationSaved,
  onRefreshAll,
  onNotify,
}: Props) {
  const { t, isEn, locale } = useI18n();

  const hydrateAiSettings = (raw?: AiSettings | null): AiSettings => {
    const mode = raw?.mode ?? 'disabled';
    const hasDual = Boolean(raw?.ollama || raw?.cloud || raw?.routing);
    const ollamaEnabled = raw?.ollama?.enabled ?? mode === 'ollama';
    const cloudEnabled = raw?.cloud?.enabled ?? mode === 'openai_compatible';
    const hasCloudKey = Boolean(raw?.cloud?.hasApiKey || raw?.hasApiKey);
    return {
      mode,
      baseUrl: raw?.baseUrl || 'http://127.0.0.1:11434/v1',
      model: raw?.model || 'qwen2.5:3b',
      apiKey: '',
      hasApiKey: hasCloudKey,
      ollama: {
        enabled: ollamaEnabled,
        baseUrl:
          raw?.ollama?.baseUrl ||
          (mode === 'ollama' ? raw?.baseUrl || 'http://127.0.0.1:11434/v1' : 'http://127.0.0.1:11434/v1'),
        model:
          raw?.ollama?.model ||
          (mode === 'ollama' ? raw?.model || 'qwen2.5:3b' : 'qwen2.5:3b'),
      },
      cloud: {
        enabled: cloudEnabled,
        baseUrl:
          raw?.cloud?.baseUrl ||
          (mode === 'openai_compatible' ? raw?.baseUrl || 'https://api.openai.com/v1' : 'https://api.openai.com/v1'),
        model:
          raw?.cloud?.model ||
          (mode === 'openai_compatible' ? raw?.model || 'gpt-4o-mini' : 'gpt-4o-mini'),
        apiKey: '',
        hasApiKey: hasCloudKey,
      },
      routing: {
        syncMatching: hasDual ? (raw?.routing?.syncMatching ?? mode) : mode,
        discovery: hasDual
          ? (raw?.routing?.discovery ?? (cloudEnabled ? 'openai_compatible' : 'disabled'))
          : mode === 'openai_compatible'
            ? 'openai_compatible'
            : 'disabled',
      },
    };
  };

  const notifProviders: Array<{
    provider: NotificationProvider;
    title: string;
    icon: typeof Bell;
    description: string;
  }> = [
    {
      provider: 'webhook',
      title: t('settings.genericWebhook'),
      icon: Webhook,
      description: t('settings.autoAdaptsToFeishu'),
    },
    {
      provider: 'telegram',
      title: 'Telegram Bot',
      icon: Send,
      description: t('settings.sendSyncSummariesAnd'),
    },
    {
      provider: 'bark',
      title: 'Bark (iOS)',
      icon: Bell,
      description: t('settings.lightweightIosPushNotifications'),
    },
  ];

  const isAdmin =
    !authStatus?.multiUserEnabled || (authStatus?.currentUser?.role ?? 'admin') === 'admin';

  const [activeTab, setActiveTab] = useState<SettingsTab>(() => {
    if (!isAdmin) return 'security';
    if (typeof window === 'undefined') return 'ai';
    const saved = window.sessionStorage.getItem(SETTINGS_TAB_STORAGE_KEY);
    if (
      saved === 'ai' ||
      saved === 'notifications' ||
      saved === 'mcp' ||
      saved === 'security' ||
      saved === 'backup' ||
      saved === 'auto-backup' ||
      saved === 'about'
    ) {
      return saved;
    }
    return 'ai';
  });

  useEffect(() => {
    if (!isAdmin && activeTab !== 'security' && activeTab !== 'about') {
      setActiveTab('security');
    }
  }, [isAdmin, activeTab]);

  const handleSelectTab = (tab: SettingsTab) => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(SETTINGS_TAB_STORAGE_KEY, tab);
    }
  };

  // Password Security State
  const [secAction, setSecAction] = useState<'change' | 'disable'>('change');
  const [secCurrentPwd, setSecCurrentPwd] = useState('');
  const [secNewPwd, setSecNewPwd] = useState('');
  const [secConfirmPwd, setSecConfirmPwd] = useState('');
  const [savingSec, setSavingSec] = useState(false);
  const [loggingOutAll, setLoggingOutAll] = useState(false);

  // Backup & Import State
  const [exportIncludeCreds, setExportIncludeCreds] = useState(false);
  const [exportIncludeHistory, setExportIncludeHistory] = useState(false);
  const [exportEncrypt, setExportEncrypt] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [showExportPassphrase, setShowExportPassphrase] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [pendingBackup, setPendingBackup] = useState<{
    fileName: string;
    payload: TunesyncBackupPayload;
  } | null>(null);
  const [pendingEncryptedBackup, setPendingEncryptedBackup] = useState<{
    fileName: string;
    envelope: TunesyncEncryptedBackup;
  } | null>(null);
  const [decryptPassphrase, setDecryptPassphrase] = useState('');
  const [showDecryptPassphrase, setShowDecryptPassphrase] = useState(false);
  const [decryptingBackup, setDecryptingBackup] = useState(false);
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [backupParseError, setBackupParseError] = useState<string | null>(null);
  const [importingBackup, setImportingBackup] = useState(false);
  const [importResult, setImportResult] = useState<BackupImportResultDto | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // AI Settings State
  const [loaded, setLoaded] = useState(Boolean(initialSettings));
  const [dirty, setDirty] = useState(false);
  const [settings, setSettings] = useState<AiSettings>(() => hydrateAiSettings(initialSettings));
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testingOllama, setTestingOllama] = useState(false);
  const [ollamaTestResult, setOllamaTestResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  const [testingCloud, setTestingCloud] = useState(false);
  const [cloudTestResult, setCloudTestResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );

  // MusicBrainz Open Metadata Settings State
  const [mbLoaded, setMbLoaded] = useState(false);
  const [mbSettings, setMbSettings] = useState<MusicBrainzSettings>(DEFAULT_MUSICBRAINZ);
  const [savingMb, setSavingMb] = useState(false);
  const [testingMb, setTestingMb] = useState(false);
  const [mbTestResult, setMbTestResult] = useState<MusicBrainzTestResultDto | null>(null);

  // Notification Settings State
  const [notifLoaded, setNotifLoaded] = useState(Boolean(initialNotificationSettings));
  const [notifDirty, setNotifDirty] = useState(false);
  const [notif, setNotif] = useState<NotificationSettings>(() =>
    initialNotificationSettings
      ? { ...DEFAULT_NOTIF, ...initialNotificationSettings, telegramBotToken: '' }
      : DEFAULT_NOTIF,
  );
  const [savingNotif, setSavingNotif] = useState(false);
  const [testingNotif, setTestingNotif] = useState(false);
  const [notifTestResult, setNotifTestResult] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  const [testingMissingWebhook, setTestingMissingWebhook] = useState(false);
  const [missingWebhookTestResult, setMissingWebhookTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (initialSettings && !dirty) {
      setSettings(hydrateAiSettings(initialSettings));
      setLoaded(true);
    }
  }, [initialSettings, dirty]);

  useEffect(() => {
    if (!isAdmin || initialSettings) return;
    let active = true;
    api
      .getAiSettings()
      .then((s) => {
        if (!active) return;
        setSettings(hydrateAiSettings(s));
        onSaved(s);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [isAdmin, initialSettings, onSaved]);

  useEffect(() => {
    if (initialNotificationSettings && !notifDirty) {
      setNotif({ ...DEFAULT_NOTIF, ...initialNotificationSettings, telegramBotToken: '' });
      setNotifLoaded(true);
    }
  }, [initialNotificationSettings, notifDirty]);

  useEffect(() => {
    if (!isAdmin || initialNotificationSettings) return;
    let active = true;
    api
      .getNotificationSettings()
      .then((s) => {
        if (!active) return;
        setNotif({ ...DEFAULT_NOTIF, ...s, telegramBotToken: '' });
        onNotificationSaved(s);
        setNotifLoaded(true);
      })
      .catch(() => {
        if (active) setNotifLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [isAdmin, initialNotificationSettings, onNotificationSaved]);

  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    api
      .getMusicBrainzSettings()
      .then((s) => {
        if (!active) return;
        setMbSettings({ ...DEFAULT_MUSICBRAINZ, ...s });
        setMbLoaded(true);
      })
      .catch(() => {
        if (active) setMbLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const toggleOllamaEnabled = (enabled: boolean) => {
    setDirty(true);
    setOllamaTestResult(null);
    setSettings((prev) => {
      const curOllama = prev.ollama ?? {
        enabled: false,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:3b',
      };
      const curCloud = prev.cloud ?? {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      };
      const curRouting = prev.routing ?? { syncMatching: 'disabled', discovery: 'disabled' };
      const nextSync: AiProviderMode = enabled
        ? curRouting.syncMatching === 'disabled'
          ? 'ollama'
          : curRouting.syncMatching
        : curRouting.syncMatching === 'ollama'
          ? curCloud.enabled
            ? 'openai_compatible'
            : 'disabled'
          : curRouting.syncMatching;
      const nextDiscovery: AiProviderMode =
        !enabled && curRouting.discovery === 'ollama' ? 'disabled' : curRouting.discovery;
      return {
        ...prev,
        mode: nextSync,
        ollama: { ...curOllama, enabled },
        routing: { syncMatching: nextSync, discovery: nextDiscovery },
      };
    });
  };

  const toggleCloudEnabled = (enabled: boolean) => {
    setDirty(true);
    setCloudTestResult(null);
    setSettings((prev) => {
      const curOllama = prev.ollama ?? {
        enabled: false,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:3b',
      };
      const curCloud = prev.cloud ?? {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      };
      const curRouting = prev.routing ?? { syncMatching: 'disabled', discovery: 'disabled' };
      const nextSync: AiProviderMode =
        !enabled && curRouting.syncMatching === 'openai_compatible'
          ? curOllama.enabled
            ? 'ollama'
            : 'disabled'
          : curRouting.syncMatching;
      const nextDiscovery: AiProviderMode = enabled
        ? curRouting.discovery === 'disabled'
          ? 'openai_compatible'
          : curRouting.discovery
        : curRouting.discovery === 'openai_compatible'
          ? 'disabled'
          : curRouting.discovery;
      return {
        ...prev,
        mode: nextSync,
        cloud: { ...curCloud, enabled },
        routing: { syncMatching: nextSync, discovery: nextDiscovery },
      };
    });
  };

  const handleDiscoverOllama = async () => {
    setDiscovering(true);
    try {
      const ollamaBaseUrl = settings.ollama?.baseUrl || 'http://127.0.0.1:11434/v1';
      const { models } = await api.listOllamaModels(ollamaBaseUrl);
      setOllamaModels(models);
      const currentModel = settings.ollama?.model || 'qwen2.5:3b';
      if (models.length > 0 && !models.includes(currentModel)) {
        setDirty(true);
        setSettings((s) => ({
          ...s,
          ollama: {
            enabled: s.ollama?.enabled ?? true,
            baseUrl: ollamaBaseUrl,
            model: models[0]!,
          },
        }));
      }
      onNotify(
        models.length > 0
          ? t('settings.foundLocalOllamaModel', { modelsLength: models.length })
          : t('settings.connectedToOllamaBut'),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDiscovering(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const routing = settings.routing ?? { syncMatching: 'disabled', discovery: 'disabled' };
      const payload: AiSettings = {
        ...settings,
        mode: routing.syncMatching,
      };
      const saved = await api.saveAiSettings(payload);
      setSettings(hydrateAiSettings(saved));
      setDirty(false);
      onSaved(saved);
      onNotify(t('settings.aiClassifierSettingsSaved'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const handleTestEngine = async (target: 'ollama' | 'openai_compatible') => {
    if (target === 'ollama') {
      setTestingOllama(true);
      setOllamaTestResult(null);
    } else {
      setTestingCloud(true);
      setCloudTestResult(null);
    }
    try {
      const res = await api.testAiSettings({ ...settings, testTarget: target });
      const result = { ok: res.ok, message: res.message };
      if (target === 'ollama') setOllamaTestResult(result);
      else setCloudTestResult(result);
    } catch (err) {
      const result = { ok: false, message: err instanceof Error ? err.message : String(err) };
      if (target === 'ollama') setOllamaTestResult(result);
      else setCloudTestResult(result);
    } finally {
      if (target === 'ollama') setTestingOllama(false);
      else setTestingCloud(false);
    }
  };

  const handleSaveMusicBrainz = async (e: FormEvent) => {
    e.preventDefault();
    setSavingMb(true);
    try {
      await api.saveMusicBrainzSettings(mbSettings);
      const refreshed = await api.getMusicBrainzSettings();
      setMbSettings({ ...DEFAULT_MUSICBRAINZ, ...refreshed });
      onNotify(t('settings.musicbrainzOpenMetadataSettings'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingMb(false);
    }
  };

  const handleTestMusicBrainz = async () => {
    setTestingMb(true);
    setMbTestResult(null);
    try {
      const res = await api.testMusicBrainzSettings();
      setMbTestResult(res);
    } catch (err) {
      setMbTestResult({
        ok: false,
        latencyMs: 0,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingMb(false);
    }
  };

  const handleSaveNotif = async (e: FormEvent) => {
    e.preventDefault();
    setSavingNotif(true);
    try {
      const saved = await api.saveNotificationSettings(notif);
      setNotif({ ...DEFAULT_NOTIF, ...saved, telegramBotToken: '' });
      setNotifDirty(false);
      onNotificationSaved(saved);
      onNotify(t('settings.notificationSettingsSaved'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingNotif(false);
    }
  };

  const handleTestNotif = async () => {
    setTestingNotif(true);
    setNotifTestResult(null);
    try {
      const res = await api.testNotificationSettings(notif);
      setNotifTestResult({ ok: res.ok, message: res.message });
    } catch (err) {
      setNotifTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingNotif(false);
    }
  };

  const handleTestMissingWebhook = async () => {
    setTestingMissingWebhook(true);
    setMissingWebhookTestResult(null);
    try {
      const res = await api.testMissingTrackWebhook(notif);
      setMissingWebhookTestResult({ ok: res.ok, message: res.message });
    } catch (err) {
      setMissingWebhookTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingMissingWebhook(false);
    }
  };

  const handleSelectBackupFile = async (file: File) => {
    setBackupParseError(null);
    setDecryptError(null);
    setImportResult(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (
        parsed &&
        parsed.format === 'tunesync-backup-encrypted' &&
        parsed.version === 1 &&
        parsed.algorithm === 'aes-256-gcm' &&
        typeof parsed.ciphertext === 'string' &&
        typeof parsed.salt === 'string' &&
        typeof parsed.iv === 'string' &&
        typeof parsed.authTag === 'string'
      ) {
        setPendingBackup(null);
        setPendingEncryptedBackup({
          fileName: file.name,
          envelope: parsed as unknown as TunesyncEncryptedBackup,
        });
        setDecryptPassphrase('');
        setShowDecryptPassphrase(false);
        return;
      }
      if (
        parsed &&
        parsed.format === 'tunesync-backup' &&
        parsed.version === 1 &&
        Array.isArray(parsed.accounts) &&
        Array.isArray(parsed.rules)
      ) {
        setPendingEncryptedBackup(null);
        setDecryptPassphrase('');
        setPendingBackup({
          fileName: file.name,
          payload: parsed as unknown as TunesyncBackupPayload,
        });
        return;
      }
      throw new Error(
        t('settings.fileIsNotA'),
      );
    } catch (err) {
      setPendingBackup(null);
      setPendingEncryptedBackup(null);
      setBackupParseError(
        err instanceof Error ? err.message : t('settings.failedToParseJson'),
      );
    }
  };

  const handleDecryptPendingBackup = async () => {
    if (!pendingEncryptedBackup) return;
    if (!decryptPassphrase.trim()) {
      setDecryptError(t('settings.pleaseEnterTheBackup'));
      return;
    }
    setDecryptingBackup(true);
    setDecryptError(null);
    try {
      const { payload } = await api.decryptBackup(
        pendingEncryptedBackup.envelope,
        decryptPassphrase,
      );
      setPendingBackup({
        fileName: pendingEncryptedBackup.fileName,
        payload,
      });
      setPendingEncryptedBackup(null);
      setDecryptPassphrase('');
      setShowDecryptPassphrase(false);
    } catch (err) {
      setDecryptError(err instanceof Error ? err.message : String(err));
    } finally {
      setDecryptingBackup(false);
    }
  };

  const allSettingsTabs: Array<{
    id: SettingsTab;
    label: string;
    icon: typeof Sparkles;
    dotTone?: 'blue' | 'emerald';
    adminOnly?: boolean;
  }> = [
    {
      id: 'ai',
      label: t('settings.aiMetadata'),
      icon: Sparkles,
      adminOnly: true,
      dotTone:
        (loaded && settings.mode !== 'disabled') || (mbLoaded && mbSettings.enabled)
          ? 'blue'
          : undefined,
    },
    {
      id: 'notifications',
      label: t('settings.notifications'),
      icon: Bell,
      adminOnly: true,
      dotTone: notifLoaded && notif.enabled ? 'emerald' : undefined,
    },
    {
      id: 'security',
      label: t('settings.accessSecurity'),
      icon: ShieldCheck,
      dotTone: authStatus?.enabled ? 'emerald' : undefined,
    },
    {
      id: 'backup',
      label: t('settings.importExport'),
      icon: DatabaseBackup,
      adminOnly: true,
    },
    {
      id: 'auto-backup',
      label: t('settings.scheduledBackup'),
      icon: Clock,
      adminOnly: true,
    },
    {
      id: 'mcp',
      label: t('settings.tabMcp'),
      icon: Plug,
      adminOnly: true,
    },
    {
      id: 'about',
      label: t('settings.tabAbout'),
      icon: Info,
      dotTone: versionStatus?.hasUpdate ? ('blue' as const) : undefined,
    },
  ];
  const settingsTabs = isAdmin
    ? allSettingsTabs
    : allSettingsTabs.filter((tab) => !tab.adminOnly);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('common.settings')}
        description={t('settings.manageAiTrackMatching')}
      />

      {/* Settings Navigation Tabs */}
      <div className="max-w-3xl">
        <div
          role="tablist"
          aria-label={t('settings.settingsCategories')}
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 w-full sm:w-auto"
        >
          {settingsTabs.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => handleSelectTab(tab.id)}
                className={cn(
                  'flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                  selected
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
                )}
              >
                <Icon
                  className={cn(
                    'size-4 shrink-0',
                    selected
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-slate-400 dark:text-zinc-500',
                  )}
                />
                <span>{tab.label}</span>
                {tab.dotTone && (
                  <span
                    className={cn(
                      'size-1.5 rounded-full shrink-0',
                      tab.dotTone === 'emerald'
                        ? 'bg-emerald-500 dark:bg-emerald-400'
                        : 'bg-blue-500 dark:bg-blue-400',
                    )}
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div key={activeTab} className="max-w-3xl space-y-6 animate-ts-page">
        {/* Tab 1: Coexisting Dual-Model AI & Scope Routing */}
        {isAdmin && activeTab === 'ai' && (
          <div className="space-y-6">
          <form onSubmit={handleSave}>
          <Card>
            <CardHeader
              title={t('settings.aiDualTitle')}
              description={t('settings.aiDualSubtitle')}
            />

            <CardBody className="space-y-6">
              {loaded && (
                <>
                  {/* Coexisting Model Rows (Full-Width Stacked, Zero Lopsided Whitespace) */}
                  <div className="space-y-3.5">
                    {/* Profile 1: Local Ollama */}
                    <div
                      className={cn(
                        'rounded-xl border transition-colors',
                        settings.ollama?.enabled
                          ? 'border-blue-300 dark:border-blue-500/60 bg-white dark:bg-zinc-900'
                          : 'border-slate-200 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-950/40',
                      )}
                    >
                      <div className="px-4 py-3.5 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={cn(
                              'size-9 rounded-lg inline-grid place-items-center shrink-0',
                              settings.ollama?.enabled
                                ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400'
                                : 'bg-slate-200/70 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400',
                            )}
                          >
                            <Bot className="size-4" />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                                {t('settings.localOllama')}
                              </span>
                              {settings.ollama?.enabled && settings.ollama.model && (
                                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                  {settings.ollama.model}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                              {t('settings.aiOllamaRoleHint')}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(settings.ollama?.enabled)}
                          aria-label={t('settings.aiOllamaEnable')}
                          onClick={() => toggleOllamaEnabled(!settings.ollama?.enabled)}
                          className={cn(
                            'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                            settings.ollama?.enabled
                              ? 'bg-blue-600 dark:bg-blue-500'
                              : 'bg-slate-200 dark:bg-zinc-700',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-block size-4.5 rounded-full bg-white shadow-xs transition-transform',
                              settings.ollama?.enabled ? 'translate-x-5.5' : 'translate-x-1',
                            )}
                          />
                        </button>
                      </div>

                      {settings.ollama?.enabled && (
                        <div className="px-4 pb-4 pt-3.5 border-t border-slate-100 dark:border-zinc-800 space-y-3.5">
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <FormField
                              label="API Base URL"
                              htmlFor="ai-ollama-base-url"
                              help={t('settings.useHttp1270')}
                            >
                              <Input
                                id="ai-ollama-base-url"
                                mono
                                value={settings.ollama.baseUrl}
                                onChange={(e) => {
                                  setDirty(true);
                                  setSettings({
                                    ...settings,
                                    ollama: { ...settings.ollama!, baseUrl: e.target.value },
                                  });
                                }}
                                required
                                placeholder="http://127.0.0.1:11434/v1"
                              />
                            </FormField>

                            <FormField
                              label={t('settings.modelName')}
                              htmlFor="ai-ollama-model"
                              action={
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  loading={discovering}
                                  onClick={handleDiscoverOllama}
                                  className="text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300"
                                >
                                  {!discovering && <RefreshCw className="size-3" />}
                                  {t('settings.fetchLocalModels')}
                                </Button>
                              }
                            >
                              {ollamaModels.length > 0 ? (
                                <Select
                                  id="ai-ollama-model"
                                  mono
                                  value={settings.ollama.model}
                                  onChange={(e) => {
                                    setDirty(true);
                                    setSettings({
                                      ...settings,
                                      ollama: { ...settings.ollama!, model: e.target.value },
                                    });
                                  }}
                                >
                                  {ollamaModels.map((m) => (
                                    <option key={m} value={m}>
                                      {m}
                                    </option>
                                  ))}
                                </Select>
                              ) : (
                                <Input
                                  id="ai-ollama-model"
                                  mono
                                  value={settings.ollama.model}
                                  onChange={(e) => {
                                    setDirty(true);
                                    setSettings({
                                      ...settings,
                                      ollama: { ...settings.ollama!, model: e.target.value },
                                    });
                                  }}
                                  required
                                  placeholder="qwen2.5:3b"
                                />
                              )}
                            </FormField>
                          </div>

                          <div className="flex items-center justify-end">
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={testingOllama}
                              onClick={() => void handleTestEngine('ollama')}
                            >
                              {testingOllama ? t('settings.testingSample') : t('settings.aiTestOllama')}
                            </Button>
                          </div>

                          {ollamaTestResult && (
                            <AlertBanner
                              tone={ollamaTestResult.ok ? 'success' : 'error'}
                              title={
                                ollamaTestResult.ok
                                  ? t('settings.connectionClassificationTestPassed')
                                  : t('settings.connectionOrClassificationTest')
                              }
                              description={localizeAlertMessage(ollamaTestResult.message, isEn)}
                            />
                          )}
                        </div>
                      )}
                    </div>

                    {/* Profile 2: Cloud OpenAI-Compatible LLM */}
                    <div
                      className={cn(
                        'rounded-xl border transition-colors',
                        settings.cloud?.enabled
                          ? 'border-blue-300 dark:border-blue-500/60 bg-white dark:bg-zinc-900'
                          : 'border-slate-200 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-950/40',
                      )}
                    >
                      <div className="px-4 py-3.5 flex items-center justify-between gap-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            className={cn(
                              'size-9 rounded-lg inline-grid place-items-center shrink-0',
                              settings.cloud?.enabled
                                ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400'
                                : 'bg-slate-200/70 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400',
                            )}
                          >
                            <Sparkles className="size-4" />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                                {t('settings.aiCloudTitle')}
                              </span>
                              {settings.cloud?.enabled && settings.cloud.model && (
                                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                                  {settings.cloud.model}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                              {t('settings.aiCloudRoleHint')}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(settings.cloud?.enabled)}
                          aria-label={t('settings.aiCloudEnable')}
                          onClick={() => toggleCloudEnabled(!settings.cloud?.enabled)}
                          className={cn(
                            'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                            settings.cloud?.enabled
                              ? 'bg-blue-600 dark:bg-blue-500'
                              : 'bg-slate-200 dark:bg-zinc-700',
                          )}
                        >
                          <span
                            className={cn(
                              'inline-block size-4.5 rounded-full bg-white shadow-xs transition-transform',
                              settings.cloud?.enabled ? 'translate-x-5.5' : 'translate-x-1',
                            )}
                          />
                        </button>
                      </div>

                      {settings.cloud?.enabled && (
                        <div className="px-4 pb-4 pt-3.5 border-t border-slate-100 dark:border-zinc-800 space-y-3.5">
                          <FormField
                            label="API Base URL"
                            htmlFor="ai-cloud-base-url"
                            help={t('settings.enterABaseUrl')}
                          >
                            <Input
                              id="ai-cloud-base-url"
                              mono
                              value={settings.cloud.baseUrl}
                              onChange={(e) => {
                                setDirty(true);
                                setSettings({
                                  ...settings,
                                  cloud: { ...settings.cloud!, baseUrl: e.target.value },
                                });
                              }}
                              required
                              placeholder="https://api.openai.com/v1"
                            />
                          </FormField>

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <FormField label={t('settings.modelName')} htmlFor="ai-cloud-model">
                              <Input
                                id="ai-cloud-model"
                                mono
                                value={settings.cloud.model}
                                onChange={(e) => {
                                  setDirty(true);
                                  setSettings({
                                    ...settings,
                                    cloud: { ...settings.cloud!, model: e.target.value },
                                  });
                                }}
                                required
                                placeholder="gpt-4o-mini / deepseek-chat"
                              />
                            </FormField>

                            <FormField
                              label="API Key"
                              htmlFor="ai-cloud-api-key"
                              help={
                                settings.cloud.hasApiKey
                                  ? t('settings.savedEncryptedLeaveBlank')
                                  : t('settings.encryptedAndStoredLocally')
                              }
                            >
                              <Input
                                id="ai-cloud-api-key"
                                type="password"
                                mono
                                value={settings.cloud.apiKey ?? ''}
                                onChange={(e) => {
                                  setDirty(true);
                                  setSettings({
                                    ...settings,
                                    cloud: { ...settings.cloud!, apiKey: e.target.value },
                                  });
                                }}
                                placeholder={settings.cloud.hasApiKey ? '••••••••••••' : 'sk-...'}
                              />
                            </FormField>
                          </div>

                          <div className="flex items-center justify-end">
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={testingCloud}
                              onClick={() => void handleTestEngine('openai_compatible')}
                            >
                              {testingCloud ? t('settings.testingSample') : t('settings.aiTestCloud')}
                            </Button>
                          </div>

                          {cloudTestResult && (
                            <AlertBanner
                              tone={cloudTestResult.ok ? 'success' : 'error'}
                              title={
                                cloudTestResult.ok
                                  ? t('settings.connectionClassificationTestPassed')
                                  : t('settings.connectionOrClassificationTest')
                              }
                              description={localizeAlertMessage(cloudTestResult.message, isEn)}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Scope Routing Section (Clean Flat Rows, No Extra Nested Boxes) */}
                  <div className="pt-5 border-t border-slate-200 dark:border-zinc-800 space-y-3">
                    <div className="flex items-center gap-2">
                      <Cpu className="size-4 text-slate-500 dark:text-zinc-400 shrink-0" />
                      <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                        {t('settings.aiScopeTitle')}
                      </div>
                    </div>

                    <div className="divide-y divide-slate-100 dark:divide-zinc-800 rounded-xl border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900">
                      <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-800 dark:text-zinc-200">
                            {t('settings.aiScopeSyncLabel')}
                          </div>
                          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {t('settings.aiScopeSyncDesc')}
                          </p>
                        </div>
                        <Select
                          value={settings.routing?.syncMatching ?? 'disabled'}
                          onChange={(e) => {
                            const val = e.target.value as AiProviderMode;
                            setDirty(true);
                            setSettings({
                              ...settings,
                              mode: val,
                              routing: {
                                syncMatching: val,
                                discovery: settings.routing?.discovery ?? 'disabled',
                              },
                            });
                          }}
                          className="sm:w-64 shrink-0"
                        >
                          <option value="disabled">{t('settings.aiScopeOptionDisabled')}</option>
                          <option value="ollama" disabled={!settings.ollama?.enabled}>
                            {t('settings.aiScopeOptionOllamaRec')}
                            {!settings.ollama?.enabled ? t('settings.aiScopeNeedEnable') : ''}
                          </option>
                          <option value="openai_compatible" disabled={!settings.cloud?.enabled}>
                            {t('settings.aiScopeOptionCloud')}
                            {!settings.cloud?.enabled ? t('settings.aiScopeNeedEnable') : ''}
                          </option>
                        </Select>
                      </div>

                      <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-800 dark:text-zinc-200">
                            {t('settings.aiScopeDiscoveryLabel')}
                          </div>
                          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                            {t('settings.aiScopeDiscoveryDesc')}
                          </p>
                        </div>
                        <Select
                          value={settings.routing?.discovery ?? 'disabled'}
                          onChange={(e) => {
                            const val = e.target.value as AiProviderMode;
                            setDirty(true);
                            setSettings({
                              ...settings,
                              routing: {
                                syncMatching: settings.routing?.syncMatching ?? 'disabled',
                                discovery: val,
                              },
                            });
                          }}
                          className="sm:w-64 shrink-0"
                        >
                          <option value="disabled">{t('settings.aiScopeOptionDisabled')}</option>
                          <option value="openai_compatible" disabled={!settings.cloud?.enabled}>
                            {t('settings.aiScopeOptionCloudRec')}
                            {!settings.cloud?.enabled ? t('settings.aiScopeNeedEnable') : ''}
                          </option>
                          <option value="ollama" disabled={!settings.ollama?.enabled}>
                            {t('settings.aiScopeOptionOllamaWarn')}
                            {!settings.ollama?.enabled ? t('settings.aiScopeNeedEnable') : ''}
                          </option>
                        </Select>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </CardBody>

            <CardFooter>
              <Button type="submit" variant="primary" loading={saving}>
                {saving ? t('common.saving') : t('settings.saveAiSettings')}
              </Button>
            </CardFooter>
          </Card>
        </form>

          <form onSubmit={handleSaveMusicBrainz}>
            <Card>
              <CardHeader
                icon={
                  <img
                    src={musicBrainzSvg}
                    alt="MusicBrainz"
                    draggable={false}
                    className="size-5 object-contain select-none"
                  />
                }
                title={
                  <span className="inline-flex items-center gap-2.5 flex-wrap">
                    <span>{t('settings.musicbrainzOpenMetadataEnrichment')}</span>
                    <span className="inline-flex items-center gap-1.5 text-xs font-normal text-slate-500 dark:text-zinc-400">
                      <span
                        className={cn(
                          'size-1.5 rounded-full shrink-0',
                          mbLoaded && mbSettings.enabled
                            ? 'bg-emerald-500'
                            : 'bg-slate-300 dark:bg-zinc-600',
                        )}
                        aria-hidden="true"
                      />
                      <span>
                        {mbLoaded && mbSettings.enabled
                          ? t('settings.enabled')
                          : t('settings.disabled')}
                      </span>
                    </span>
                  </span>
                }
                description={t('settings.connectsToTheFree')}
              />

              <CardBody className="space-y-4">
                <div className="divide-y divide-slate-200 dark:divide-zinc-800 rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/40 dark:bg-zinc-950/30">
                  <div className="p-3.5 sm:px-4 flex items-center justify-between gap-4">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                        {t('settings.enableMusicbrainzMetadataEnrichment')}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('settings.automaticallyQueriesOpenRecording')}
                      </p>
                    </div>
                    <Switch
                      checked={mbLoaded && mbSettings.enabled}
                      disabled={!mbLoaded}
                      ariaLabel={t('settings.enableMusicbrainzMetadataEnrichment')}
                      onChange={(nextEnabled) =>
                        setMbSettings((prev) => ({ ...prev, enabled: nextEnabled }))
                      }
                    />
                  </div>

                  <div
                    className={cn(
                      'p-3.5 sm:px-4 flex items-center justify-between gap-4 transition-opacity',
                      (!mbLoaded || !mbSettings.enabled) && 'opacity-55',
                    )}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                        {t('settings.autoFillMissingIsrc')}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('settings.looksUpMissingIsrc')}
                      </p>
                    </div>
                    <Switch
                      checked={mbLoaded && mbSettings.enrichMissingIsrc}
                      disabled={!mbLoaded || !mbSettings.enabled}
                      ariaLabel={t('settings.autoFillMissingIsrc')}
                      onChange={(next) =>
                        setMbSettings((prev) => ({ ...prev, enrichMissingIsrc: next }))
                      }
                    />
                  </div>

                  <div
                    className={cn(
                      'p-3.5 sm:px-4 flex items-center justify-between gap-4 transition-opacity',
                      (!mbLoaded || !mbSettings.enabled) && 'opacity-55',
                    )}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                        {t('settings.assistStudioLiveVersion')}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('settings.usesMusicbrainzRecordingTags')}
                      </p>
                    </div>
                    <Switch
                      checked={mbLoaded && mbSettings.assistVersionClassification}
                      disabled={!mbLoaded || !mbSettings.enabled}
                      ariaLabel={t('settings.assistStudioLiveVersion')}
                      onChange={(next) =>
                        setMbSettings((prev) => ({ ...prev, assistVersionClassification: next }))
                      }
                    />
                  </div>
                </div>

                {mbTestResult && (
                  <AlertBanner
                    tone={mbTestResult.ok ? 'success' : 'error'}
                    title={
                      mbTestResult.ok
                        ? t('settings.musicbrainzConnectionSucceeded')
                        : t('settings.musicbrainzConnectionFailed')
                    }
                    description={localizeAlertMessage(mbTestResult.message, isEn)}
                  >
                    {(mbTestResult.latencyMs > 0 || mbTestResult.sampleMbid) && (
                      <div className="mt-1.5 flex items-center gap-2 flex-wrap text-[11.5px] text-slate-600 dark:text-zinc-300">
                        {mbTestResult.latencyMs > 0 && (
                          <Pill tone="neutral" mono>
                            {t('settings.latencyMs', { mbTestResultLatencyMs: mbTestResult.latencyMs })}
                          </Pill>
                        )}
                        {mbTestResult.sampleMbid && (
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-200">
                            {t('settings.sampleMbid', { mbTestResultSampleMbid: mbTestResult.sampleMbid })}
                          </span>
                        )}
                      </div>
                    )}
                  </AlertBanner>
                )}
              </CardBody>

              <CardFooter>
                <Button
                  variant="secondary"
                  loading={testingMb}
                  onClick={() => void handleTestMusicBrainz()}
                >
                  {testingMb ? t('settings.testing') : t('settings.testConnection')}
                </Button>
                <Button type="submit" variant="primary" loading={savingMb} disabled={!mbLoaded}>
                  {savingMb ? t('common.saving') : t('settings.saveSettings')}
                </Button>
              </CardFooter>
            </Card>
          </form>
          </div>
        )}

        {/* Tab 2: Notification Push Settings */}
        {isAdmin && activeTab === 'notifications' && (
          <form onSubmit={handleSaveNotif}>
          <Card>
            <CardHeader
              title={t('settings.notificationPush')}
              description={t('settings.receiveAlertsWhenBackground')}
              action={
                <Switch
                  checked={notifLoaded && notif.enabled}
                  disabled={!notifLoaded}
                  label={
                    notifLoaded && notif.enabled ? t('settings.enabled') : t('settings.disabled2')
                  }
                  ariaLabel={t('settings.toggleNotificationPush')}
                  onChange={(nextEnabled) => {
                    setNotifDirty(true);
                    setNotif((prev) => ({ ...prev, enabled: nextEnabled }));
                  }}
                />
              }
            />

            <CardBody className="space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {notifProviders.map((opt) => {
                  const Icon = opt.icon;
                  const active = notifLoaded && notif.provider === opt.provider;
                  return (
                    <button
                      key={opt.provider}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setNotifDirty(true);
                        setNotifTestResult(null);
                        setNotif((prev) => ({ ...prev, provider: opt.provider }));
                      }}
                      className={cn(
                        'p-4 rounded-xl border text-left flex flex-col gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                        active
                          ? 'border-blue-500 dark:border-blue-400 bg-blue-50/50 dark:bg-blue-950/30 ring-1 ring-blue-500/30'
                          : 'border-slate-200 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-950/50 hover:bg-slate-50 dark:hover:bg-zinc-800/50 hover:border-slate-300 dark:hover:border-zinc-700',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 w-full">
                        <span
                          className={cn(
                            'size-8 rounded-lg inline-grid place-items-center shrink-0',
                            active
                              ? 'bg-blue-100 dark:bg-blue-950/70 text-blue-600 dark:text-blue-400'
                              : 'bg-slate-200/70 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400',
                          )}
                        >
                          <Icon className="size-4" />
                        </span>
                        <span
                          className={cn(
                            'size-4 rounded-full border inline-grid place-items-center shrink-0',
                            active
                              ? 'border-blue-600 dark:border-blue-500 bg-blue-600 dark:bg-blue-500 text-white'
                              : 'border-slate-300 dark:border-zinc-600 bg-white dark:bg-zinc-900',
                          )}
                        >
                          {active && <Check className="size-2.5" />}
                        </span>
                      </div>
                      <div className="space-y-1">
                        <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                          {opt.title}
                        </div>
                        <div className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
                          {opt.description}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {notifLoaded && notif.provider === 'webhook' && (
                <FormField
                  label="Webhook URL"
                  htmlFor="notif-webhook-url"
                  help={t('settings.supportsFeishuDingtalkDiscord')}
                >
                  <Input
                    id="notif-webhook-url"
                    mono
                    value={notif.webhookUrl ?? ''}
                    onChange={(e) => {
                      setNotifDirty(true);
                      setNotif({ ...notif, webhookUrl: e.target.value });
                    }}
                    placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                  />
                </FormField>
              )}

              {notifLoaded && notif.provider === 'telegram' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <FormField
                    label="Bot Token"
                    htmlFor="notif-tg-token"
                    help={
                      notif.hasTelegramBotToken
                        ? t('settings.savedEncryptedLeaveBlank')
                        : t('settings.obtainFromBotfather')
                    }
                  >
                    <Input
                      id="notif-tg-token"
                      type="password"
                      mono
                      value={notif.telegramBotToken ?? ''}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, telegramBotToken: e.target.value });
                      }}
                      placeholder={notif.hasTelegramBotToken ? '••••••••••••' : '123456:ABC-DEF...'}
                    />
                  </FormField>
                  <FormField
                    label="Chat ID"
                    htmlFor="notif-tg-chat"
                    help={t('settings.numericUserOrGroup')}
                  >
                    <Input
                      id="notif-tg-chat"
                      mono
                      value={notif.telegramChatId ?? ''}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, telegramChatId: e.target.value });
                      }}
                      placeholder="123456789"
                    />
                  </FormField>
                </div>
              )}

              {notifLoaded && notif.provider === 'bark' && (
                <FormField
                  label={t('settings.barkPushUrl')}
                  htmlFor="notif-bark-url"
                  help={t('settings.enterTheFullPush')}
                >
                  <Input
                    id="notif-bark-url"
                    mono
                    value={notif.barkUrl ?? ''}
                    onChange={(e) => {
                      setNotifDirty(true);
                      setNotif({ ...notif, barkUrl: e.target.value });
                    }}
                    placeholder="https://api.day.app/YOUR_DEVICE_KEY"
                  />
                </FormField>
              )}

              {/* Trigger Events */}
              <div className="pt-4 border-t border-slate-200 dark:border-zinc-800 space-y-2.5">
                <div className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                  {t('settings.triggerEvents')}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs text-slate-600 dark:text-zinc-300">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={notif.onSyncFinished}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, onSyncFinished: e.target.checked });
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    {t('settings.sendSummaryWhenSync')}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={notif.onlyNotifyWhenChanged}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, onlyNotifyWhenChanged: e.target.checked });
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    {t('settings.notifyOnlyWhenTracks')}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={notif.onAuthExpired}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, onAuthExpired: e.target.checked });
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    {t('settings.alertWhenAccountCookie')}
                  </label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={notif.onSyncError}
                      onChange={(e) => {
                        setNotifDirty(true);
                        setNotif({ ...notif, onSyncError: e.target.checked });
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    {t('settings.alertWhenASync')}
                  </label>
                </div>
              </div>

              {/* Missing Tracks Automation Webhook (Lossless Local Library Loop) */}
              <div className="pt-4 border-t border-slate-200 dark:border-zinc-800 space-y-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-xs font-medium text-slate-800 dark:text-zinc-200">
                      {t('settings.missingTracksAutomationWebhook')}
                    </div>
                    <div className="text-[11.5px] text-slate-500 dark:text-zinc-400">
                      {t('settings.notifyOrTriggerA')}
                    </div>
                  </div>
                  <Switch
                    checked={notifLoaded && Boolean(notif.onMissingTracks)}
                    disabled={!notifLoaded}
                    ariaLabel={t('settings.toggleMissingTracksNotification')}
                    onChange={(next) => {
                      setNotifDirty(true);
                      setMissingWebhookTestResult(null);
                      setNotif((prev) => ({ ...prev, onMissingTracks: next }));
                    }}
                  />
                </div>

                <FormField
                  label={t('settings.dedicatedMissingTrackWebhook')}
                  htmlFor="notif-missing-webhook-url"
                  action={
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      loading={testingMissingWebhook}
                      onClick={handleTestMissingWebhook}
                    >
                      {!testingMissingWebhook && <Webhook className="size-3" />}
                      {testingMissingWebhook
                        ? t('settings.testing2')
                        : t('settings.testMissingWebhook')}
                    </Button>
                  }
                  help={t('settings.leaveBlankToUse')}
                >
                  <Input
                    id="notif-missing-webhook-url"
                    mono
                    value={notif.missingTrackWebhookUrl ?? ''}
                    onChange={(e) => {
                      setNotifDirty(true);
                      setMissingWebhookTestResult(null);
                      setNotif({ ...notif, missingTrackWebhookUrl: e.target.value });
                    }}
                    placeholder="https://n8n.example.com/webhook/tunesync-missing"
                  />
                </FormField>

                {missingWebhookTestResult && (
                  <AlertBanner
                    tone={missingWebhookTestResult.ok ? 'success' : 'error'}
                    title={
                      missingWebhookTestResult.ok
                        ? t('settings.missingTrackWebhookTest')
                        : t('settings.missingTrackWebhookTest2')
                    }
                    description={localizeAlertMessage(missingWebhookTestResult.message, isEn)}
                  />
                )}

                <div className="rounded-xl border border-blue-200/70 dark:border-blue-900/60 bg-blue-50/50 dark:bg-blue-950/25 px-3.5 py-3 text-xs leading-relaxed text-slate-600 dark:text-zinc-300 space-y-1.5">
                  <div className="font-medium text-slate-800 dark:text-zinc-100">
                    {t('settings.losslessLibraryAutomationLoop')}
                  </div>
                  <p>
                    {t('settings.missingWebhookStep1Prefix')}
                    <code className="font-mono text-[11px] px-1 py-0.5 rounded bg-white/80 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-700 text-blue-700 dark:text-blue-300">
                      NOT_FOUND
                    </code>
                    {t('settings.missingWebhookStep1Mid')}{' '}
                    <code className="font-mono text-[11px] px-1 py-0.5 rounded bg-white/80 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-700 text-blue-700 dark:text-blue-300">
                      tunesync.tracks_missing
                    </code>{' '}
                    {t('settings.missingWebhookStep1Suffix')}
                  </p>
                  <p>
                    {t('settings.missingWebhookStep2Prefix')}{' '}
                    <code className="font-mono text-[11px] px-1 py-0.5 rounded bg-white/80 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-700 text-slate-800 dark:text-zinc-200">
                      {t('settings.missingWebhookStep2Endpoint')}
                    </code>{' '}
                    {t('settings.missingWebhookStep2Suffix')}
                  </p>
                </div>
              </div>

              {notifTestResult && (
                <AlertBanner
                  tone={notifTestResult.ok ? 'success' : 'error'}
                  title={
                    notifTestResult.ok
                      ? t('settings.testNotificationSent')
                      : t('settings.failedToSendTest')
                  }
                  description={localizeAlertMessage(notifTestResult.message, isEn)}
                />
              )}
            </CardBody>

            <CardFooter>
              <Button variant="secondary" loading={testingNotif} onClick={handleTestNotif}>
                {testingNotif
                  ? t('settings.sending')
                  : t('settings.sendTestNotification')}
              </Button>
              <Button type="submit" variant="primary" loading={savingNotif}>
                {savingNotif
                  ? t('common.saving')
                  : t('settings.saveNotificationSettings')}
              </Button>
            </CardFooter>
          </Card>
        </form>
        )}

        {/* Tab 3: Access Password & Public Cloud Security Card */}
        {activeTab === 'security' && (
          <div className="space-y-6">
          {isAdmin && (
          <Card>
          <CardHeader
            title={
              <span className="inline-flex items-center gap-2.5 flex-wrap">
                <span>{t('settings.accessPasswordPublicCloud')}</span>
                <span className="inline-flex items-center gap-1.5 text-xs font-normal text-slate-500 dark:text-zinc-400">
                  <span
                    className={cn(
                      'size-1.5 rounded-full shrink-0',
                      authStatus?.enabled ? 'bg-emerald-500' : 'bg-amber-500',
                    )}
                    aria-hidden="true"
                  />
                  <span>
                    {authStatus?.enabled
                      ? authStatus.managedByEnv
                        ? t('settings.enforcedByEnvVar')
                        : t('settings.passwordEnabled')
                      : t('settings.disabledLocalOnly')}
                  </span>
                </span>
              </span>
            }
            description={t('settings.enableAnAccessPassword')}
          />
          <CardBody className="space-y-5">
            {authStatus?.managedByEnv ? (
              <div className="space-y-3">
                <AlertBanner
                  tone="info"
                  title={t('settings.managedByTunesyncPassword')}
                  description={t('settings.globalPasswordProtectionIs')}
                />
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    loading={loggingOutAll}
                    onClick={async () => {
                      if (
                        !confirm(
                          t('settings.invalidateLoginSessionsOn'),
                        )
                      ) {
                        return;
                      }
                      setLoggingOutAll(true);
                      try {
                        await api.logoutAll();
                        onAuthStatusChange({
                          ...authStatus,
                          authenticated: false,
                        });
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : String(err), true);
                      } finally {
                        setLoggingOutAll(false);
                      }
                    }}
                  >
                    {!loggingOutAll && <LogOut className="size-3.5" />}
                    {t('settings.signOutAllDevices')}
                  </Button>
                </div>
              </div>
            ) : !authStatus?.enabled ? (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (secNewPwd.trim().length < 6) {
                    onNotify(
                      t('settings.accessPasswordMustBe'),
                      true,
                    );
                    return;
                  }
                  if (secNewPwd !== secConfirmPwd) {
                    onNotify(t('settings.passwordsDoNotMatch'), true);
                    return;
                  }
                  setSavingSec(true);
                  try {
                    const res = await api.configureAuth({
                      action: 'enable',
                      newPassword: secNewPwd.trim(),
                    });
                    setSecNewPwd('');
                    setSecConfirmPwd('');
                    onAuthStatusChange(res.status);
                    onNotify(res.message);
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : String(err), true);
                  } finally {
                    setSavingSec(false);
                  }
                }}
                className="space-y-4"
              >
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <FormField
                    label={t('settings.setAccessPassword')}
                    htmlFor="sec-enable-pwd"
                    help={t('settings.atLeast6Characters')}
                  >
                    <Input
                      id="sec-enable-pwd"
                      type="password"
                      autoComplete="new-password"
                      value={secNewPwd}
                      onChange={(e) => setSecNewPwd(e.target.value)}
                      placeholder={t('settings.enterAStrongAccess')}
                      required
                    />
                  </FormField>
                  <FormField label={t('settings.confirmPassword')} htmlFor="sec-enable-confirm">
                    <Input
                      id="sec-enable-confirm"
                      type="password"
                      autoComplete="new-password"
                      value={secConfirmPwd}
                      onChange={(e) => setSecConfirmPwd(e.target.value)}
                      placeholder={t('settings.reEnterPasswordTo')}
                      required
                    />
                  </FormField>
                </div>
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <span className="text-[11.5px] text-slate-500 dark:text-zinc-400">
                    {t('settings.yourCurrentBrowserStays')}
                  </span>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={savingSec}
                    disabled={!secNewPwd || !secConfirmPwd}
                  >
                    {!savingSec && <Lock className="size-3.5" />}
                    {savingSec
                      ? t('settings.enabling')
                      : t('settings.enablePasswordProtection')}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="inline-flex rounded-lg border border-slate-200 dark:border-zinc-800 p-0.5 bg-slate-50 dark:bg-zinc-950">
                    <button
                      type="button"
                      onClick={() => setSecAction('change')}
                      className={cn(
                        'px-3 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                        secAction === 'change'
                          ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-2xs'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200',
                      )}
                    >
                      {t('settings.changePassword')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSecAction('disable')}
                      className={cn(
                        'px-3 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                        secAction === 'disable'
                          ? 'bg-white dark:bg-zinc-800 text-rose-600 dark:text-rose-400 shadow-2xs'
                          : 'text-slate-500 dark:text-zinc-400 hover:text-slate-800 dark:hover:text-zinc-200',
                      )}
                    >
                      {t('settings.disableProtection')}
                    </button>
                  </div>

                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    loading={loggingOutAll}
                    onClick={async () => {
                      if (
                        !confirm(
                          t('settings.invalidateAllSignedIn'),
                        )
                      ) {
                        return;
                      }
                      setLoggingOutAll(true);
                      try {
                        await api.logoutAll();
                        onAuthStatusChange({
                          ...authStatus,
                          authenticated: false,
                        });
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : String(err), true);
                      } finally {
                        setLoggingOutAll(false);
                      }
                    }}
                  >
                    {!loggingOutAll && <LogOut className="size-3" />}
                    {t('settings.signOutAll')}
                  </Button>
                </div>

                {secAction === 'change' ? (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (secNewPwd.trim().length < 6) {
                        onNotify(
                          t('settings.newPasswordMustBe'),
                          true,
                        );
                        return;
                      }
                      if (secNewPwd !== secConfirmPwd) {
                        onNotify(t('settings.newPasswordsDoNot'), true);
                        return;
                      }
                      setSavingSec(true);
                      try {
                        const res = await api.configureAuth({
                          action: 'change',
                          currentPassword: secCurrentPwd,
                          newPassword: secNewPwd.trim(),
                        });
                        setSecCurrentPwd('');
                        setSecNewPwd('');
                        setSecConfirmPwd('');
                        onAuthStatusChange(res.status);
                        onNotify(res.message);
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : String(err), true);
                      } finally {
                        setSavingSec(false);
                      }
                    }}
                    className="space-y-3"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <FormField label={t('settings.currentPassword')} htmlFor="sec-cur-pwd">
                        <Input
                          id="sec-cur-pwd"
                          type="password"
                          autoComplete="current-password"
                          value={secCurrentPwd}
                          onChange={(e) => setSecCurrentPwd(e.target.value)}
                          placeholder={t('settings.enterCurrentPassword')}
                          required
                        />
                      </FormField>
                      <FormField
                        label={t('settings.newPasswordMin6')}
                        htmlFor="sec-new-pwd"
                      >
                        <Input
                          id="sec-new-pwd"
                          type="password"
                          autoComplete="new-password"
                          value={secNewPwd}
                          onChange={(e) => setSecNewPwd(e.target.value)}
                          placeholder={t('settings.enterNewPassword')}
                          required
                        />
                      </FormField>
                      <FormField
                        label={t('settings.confirmNewPassword')}
                        htmlFor="sec-confirm-pwd"
                      >
                        <Input
                          id="sec-confirm-pwd"
                          type="password"
                          autoComplete="new-password"
                          value={secConfirmPwd}
                          onChange={(e) => setSecConfirmPwd(e.target.value)}
                          placeholder={t('settings.reEnterNewPassword')}
                          required
                        />
                      </FormField>
                    </div>
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        loading={savingSec}
                        disabled={!secCurrentPwd || !secNewPwd || !secConfirmPwd}
                      >
                        {savingSec
                          ? t('settings.updating')
                          : t('settings.updatePassword')}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (
                        !confirm(
                          t('settings.disableAccessPasswordProtection'),
                        )
                      ) {
                        return;
                      }
                      setSavingSec(true);
                      try {
                        const res = await api.configureAuth({
                          action: 'disable',
                          currentPassword: secCurrentPwd,
                        });
                        setSecCurrentPwd('');
                        onAuthStatusChange(res.status);
                        onNotify(res.message);
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : String(err), true);
                      } finally {
                        setSavingSec(false);
                      }
                    }}
                    className="space-y-3"
                  >
                    <FormField
                      label={t('settings.verifyCurrentPasswordTo')}
                      htmlFor="sec-disable-pwd"
                      help={t('settings.onlyRecommendedForLocalhost')}
                    >
                      <div className="flex items-center gap-2.5">
                        <Input
                          id="sec-disable-pwd"
                          type="password"
                          autoComplete="current-password"
                          value={secCurrentPwd}
                          onChange={(e) => setSecCurrentPwd(e.target.value)}
                          placeholder={t('settings.enterCurrentPassword2')}
                          required
                        />
                        <Button
                          type="submit"
                          variant="danger-soft"
                          size="sm"
                          loading={savingSec}
                          disabled={!secCurrentPwd}
                          className="shrink-0"
                        >
                          {savingSec
                            ? t('settings.disabling')
                            : t('settings.disableProtection2')}
                        </Button>
                      </div>
                    </FormField>
                  </form>
                )}
              </div>
            )}

            {/* Public Cloud Deployment Tips */}
            <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200/80 dark:border-zinc-800 px-3.5 py-3 text-[11.5px] text-slate-600 dark:text-zinc-400 space-y-1.5 leading-relaxed">
              <div className="font-medium text-slate-700 dark:text-zinc-300">
                {t('settings.publicCloudVpsDocker')}
              </div>
              <ul className="list-disc pl-4 space-y-1">
                <li>
                  {t('settings.securityTipEnvPrefix')}{' '}
                  <code className="font-mono text-slate-800 dark:text-zinc-200">
                    {t('settings.securityTipEnvExample')}
                  </code>{' '}
                  {t('settings.securityTipEnvSuffix')}
                </li>
                <li>
                  {t('settings.securityTipHttpsPrefix')}{' '}
                  <code className="font-mono text-slate-800 dark:text-zinc-200">
                    X-Forwarded-Proto: https
                  </code>{' '}
                  {t('settings.securityTipHttpsMid')} <code className="font-mono">Secure</code>{' '}
                  {t('settings.securityTipHttpsSuffix')}
                </li>
                <li>{t('settings.securityTipBruteForce')}</li>
              </ul>
            </div>
          </CardBody>
        </Card>
          )}

        <HouseholdUsersCard
          authStatus={authStatus}
          onAuthStatusChange={onAuthStatusChange}
          onNotify={onNotify}
        />
        </div>
        )}

        {/* Tab 4: Manual Backup & Import Card */}
        {isAdmin && activeTab === 'backup' && (
          <Card>
          <CardHeader
            title={t('settings.configurationMappingBackupImport')}
            description={t('settings.exportAccountsSyncRules')}
            action={
              <Pill tone="info">
                <DatabaseBackup className="size-3" />
                JSON v1
              </Pill>
            }
          />
          <CardBody className="space-y-6">
            {/* Export Section */}
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="text-[13.5px] font-medium text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                    <Download className="size-4 text-blue-600 dark:text-blue-400" />
                    {t('settings.oneClickBackupExport')}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                    {t('settings.exportAStandardJson')}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={exportingBackup}
                  onClick={async () => {
                    if (exportEncrypt && exportPassphrase.length < 6) {
                      onNotify(
                        t('settings.encryptionPassphraseMustBe'),
                        true,
                      );
                      return;
                    }
                    setExportingBackup(true);
                    try {
                      const exported = exportEncrypt
                        ? await api.exportBackupEncrypted({
                            includeCredentials: exportIncludeCreds,
                            includeHistory: exportIncludeHistory,
                            passphrase: exportPassphrase,
                          })
                        : await api.exportBackup({
                            includeCredentials: exportIncludeCreds,
                            includeHistory: exportIncludeHistory,
                          });
                      const stamp = new Date(exported.exportedAt)
                        .toISOString()
                        .replace(/[-:]/g, '')
                        .replace(/\.\d+Z$/, '')
                        .replace('T', '-');
                      const isEncrypted = exported.format === 'tunesync-backup-encrypted';
                      const fileName = `tunesync-backup-${exportIncludeCreds ? 'full' : 'safe'}-${stamp}${isEncrypted ? '.enc' : ''}.json`;
                      const blob = new Blob([JSON.stringify(exported, null, 2)], {
                        type: 'application/json;charset=utf-8',
                      });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = fileName;
                      document.body.appendChild(a);
                      a.click();
                      a.remove();
                      URL.revokeObjectURL(url);
                      if (isEncrypted) {
                        const s = exported.summary;
                        onNotify(
                          s
                            ? t('settings.exportedEncryptedBackupAccounts', { fileName, sAccounts: s.accounts, sRules: s.rules, sMappings: s.mappings })
                            : t('settings.exportedEncryptedBackupAes', { fileName }),
                        );
                      } else {
                        onNotify(
                          t('settings.exportedBackupAccountsRules', { fileName, accountsLength: exported.accounts.length, rulesLength: exported.rules.length, mappingsLength: exported.mappings.length }),
                        );
                      }
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : String(err), true);
                    } finally {
                      setExportingBackup(false);
                    }
                  }}
                >
                  {!exportingBackup &&
                    (exportEncrypt ? <Lock className="size-3.5" /> : <Download className="size-3.5" />)}
                  {exportingBackup
                    ? t('settings.packaging')
                    : exportEncrypt
                      ? t('settings.exportEncryptedEncJson')
                      : t('settings.exportJsonBackup')}
                </Button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-slate-200/80 dark:border-zinc-800 text-xs text-slate-600 dark:text-zinc-300">
                <label className="flex items-start gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={exportIncludeCreds}
                    onChange={(e) => setExportIncludeCreds(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500"
                  />
                  <span>
                    <span className="font-medium text-slate-800 dark:text-zinc-200">
                      {t('common.includeAccountCredentialsApi')}
                    </span>
                    <span className="block text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                      {t('settings.offByDefaultSanitized')}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={exportIncludeHistory}
                    onChange={(e) => setExportIncludeHistory(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500"
                  />
                  <span>
                    <span className="font-medium text-slate-800 dark:text-zinc-200">
                      {t('common.includeSyncRunHistory')}
                    </span>
                    <span className="block text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                      {t('settings.includesPastSyncRun')}
                    </span>
                  </span>
                </label>
                <label className="flex items-start gap-2 cursor-pointer select-none sm:col-span-2 pt-1">
                  <input
                    type="checkbox"
                    checked={exportEncrypt}
                    onChange={(e) => {
                      setExportEncrypt(e.target.checked);
                      if (!e.target.checked) {
                        setExportPassphrase('');
                        setShowExportPassphrase(false);
                      }
                    }}
                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500"
                  />
                  <span>
                    <span className="font-medium text-slate-800 dark:text-zinc-200">
                      {t('settings.encryptBackupWithCustom')}
                    </span>
                    <span className="block text-[11px] text-slate-500 dark:text-zinc-400 mt-0.5">
                      {t('settings.encryptsOutputAsEnc')}
                    </span>
                  </span>
                </label>
              </div>

              {exportEncrypt && (
                <FormField
                  label={t('settings.backupEncryptionPassphraseMin')}
                  htmlFor="manual-export-passphrase"
                  help={t('settings.rememberThisPassphraseThe')}
                >
                  <div className="relative max-w-md">
                    <Input
                      id="manual-export-passphrase"
                      type={showExportPassphrase ? 'text' : 'password'}
                      autoComplete="new-password"
                      mono
                      value={exportPassphrase}
                      onChange={(e) => setExportPassphrase(e.target.value)}
                      placeholder={t('settings.enterPassphraseMin6')}
                      className="pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowExportPassphrase((v) => !v)}
                      aria-label={
                        showExportPassphrase
                          ? t('common.hidePassphrase')
                          : t('common.showPassphrase')
                      }
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200 cursor-pointer"
                    >
                      {showExportPassphrase ? (
                        <EyeOff className="size-4" />
                      ) : (
                        <Eye className="size-4" />
                      )}
                    </button>
                  </div>
                </FormField>
              )}

              {exportIncludeCreds && exportEncrypt && (
                <AlertBanner
                  tone="success"
                  icon={<ShieldCheck className="size-5" />}
                  title={t('settings.credentialsProtectedWithAes')}
                  description={t('settings.allPlatformCookiesOauth')}
                />
              )}

              {exportIncludeCreds && !exportEncrypt && (
                <AlertBanner
                  tone="warning"
                  title={t('settings.warningExportingPlaintextCredentials')}
                  description={t('settings.thisBackupIncludesPlatform')}
                />
              )}
            </div>

            {/* Import Section */}
            <div className="space-y-4">
              <div className="space-y-1">
                <div className="text-[13.5px] font-medium text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                  <Upload className="size-4 text-blue-600 dark:text-blue-400" />
                  {t('settings.importFromBackupFile')}
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  {t('settings.importDescPrefix')}{' '}
                  <span className="font-mono">.json</span> {t('settings.importDescMid')}{' '}
                  <span className="font-mono">.enc.json</span> {t('settings.importDescSuffix')}
                </p>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json,.enc.json"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  await handleSelectBackupFile(file);
                }}
              />

              <div
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDraggingFile(true);
                }}
                onDragLeave={() => setDraggingFile(false)}
                onDrop={async (e) => {
                  e.preventDefault();
                  setDraggingFile(false);
                  const file = e.dataTransfer.files?.[0];
                  if (!file) return;
                  await handleSelectBackupFile(file);
                }}
                className={cn(
                  'rounded-xl border-2 border-dashed p-5 text-center transition-colors cursor-pointer',
                  draggingFile
                    ? 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/30'
                    : 'border-slate-200 dark:border-zinc-800 hover:border-blue-400 dark:hover:border-blue-600 bg-slate-50/40 dark:bg-zinc-950/40',
                )}
              >
                <FileJson className="size-6 mx-auto text-slate-400 dark:text-zinc-500 mb-2" />
                <div className="text-xs font-medium text-slate-700 dark:text-zinc-200">
                  {t('settings.dropzonePrefix')}{' '}
                  <span className="font-mono">.json</span> /{' '}
                  <span className="font-mono">.enc.json</span> {t('settings.dropzoneSuffix')}
                </div>
                <div className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">
                  {t('settings.supportsPlaintextOrAes')}
                </div>
              </div>

              {backupParseError && (
                <AlertBanner
                  tone="error"
                  title={t('settings.failedToParseBackup')}
                  description={backupParseError}
                />
              )}

              {pendingEncryptedBackup && (
                <div className="rounded-xl border border-blue-200 dark:border-blue-900/70 bg-blue-50/40 dark:bg-blue-950/20 p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <KeyRound className="size-4 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate font-mono">
                        {pendingEncryptedBackup.fileName}
                      </span>
                      <Pill tone="info">
                        <Lock className="size-3" />
                        {t('settings.aes256GcmEncrypted')}
                      </Pill>
                      <Pill
                        tone={
                          pendingEncryptedBackup.envelope.includeCredentials ? 'warning' : 'neutral'
                        }
                      >
                        {pendingEncryptedBackup.envelope.includeCredentials
                          ? t('common.includesCredentials')
                          : t('settings.sanitizedBackup')}
                      </Pill>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                        {t('settings.exported')}
                        {new Date(pendingEncryptedBackup.envelope.exportedAt).toLocaleString(locale)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setPendingEncryptedBackup(null);
                          setDecryptPassphrase('');
                          setDecryptError(null);
                        }}
                        className="text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                      >
                        {t('settings.remove')}
                      </button>
                    </div>
                  </div>

                  {pendingEncryptedBackup.envelope.summary && (
                    <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                      {[
                        {
                          label: t('settings.accounts'),
                          value: pendingEncryptedBackup.envelope.summary.accounts,
                        },
                        {
                          label: t('common.syncRules'),
                          value: pendingEncryptedBackup.envelope.summary.rules,
                        },
                        {
                          label: t('settings.mappings'),
                          value: pendingEncryptedBackup.envelope.summary.mappings,
                        },
                        {
                          label: t('settings.snapshots'),
                          value: pendingEncryptedBackup.envelope.summary.snapshots,
                        },
                        {
                          label: t('settings.reviews'),
                          value: pendingEncryptedBackup.envelope.summary.reviews,
                        },
                        {
                          label: t('settings.trackCache'),
                          value: pendingEncryptedBackup.envelope.summary.trackCache,
                        },
                      ].map((stat) => (
                        <div
                          key={stat.label}
                          className="rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 px-2.5 py-2 text-center"
                        >
                          <div className="text-sm font-semibold font-mono text-slate-900 dark:text-zinc-100">
                            {stat.value}
                          </div>
                          <div className="text-[10.5px] text-slate-500 dark:text-zinc-400 mt-0.5">
                            {stat.label}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <FormField
                    label={t('settings.enterDecryptionPassphraseTo')}
                    htmlFor="manual-import-decrypt-passphrase"
                    error={decryptError ?? undefined}
                  >
                    <div className="flex items-center gap-2.5 flex-col sm:flex-row">
                      <div className="relative w-full">
                        <Input
                          id="manual-import-decrypt-passphrase"
                          type={showDecryptPassphrase ? 'text' : 'password'}
                          autoComplete="current-password"
                          mono
                          value={decryptPassphrase}
                          onChange={(e) => {
                            setDecryptPassphrase(e.target.value);
                            if (decryptError) setDecryptError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && decryptPassphrase.trim() && !decryptingBackup) {
                              e.preventDefault();
                              void handleDecryptPendingBackup();
                            }
                          }}
                          placeholder={t('settings.enterThePassphraseUsed')}
                          className="pr-9"
                        />
                        <button
                          type="button"
                          onClick={() => setShowDecryptPassphrase((v) => !v)}
                          aria-label={
                            showDecryptPassphrase
                              ? t('common.hidePassphrase')
                              : t('common.showPassphrase')
                          }
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200 cursor-pointer"
                        >
                          {showDecryptPassphrase ? (
                            <EyeOff className="size-4" />
                          ) : (
                            <Eye className="size-4" />
                          )}
                        </button>
                      </div>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        loading={decryptingBackup}
                        disabled={!decryptPassphrase.trim()}
                        onClick={handleDecryptPendingBackup}
                        className="shrink-0 w-full sm:w-auto"
                      >
                        {!decryptingBackup && <Unlock className="size-3.5" />}
                        {decryptingBackup
                          ? t('settings.decrypting')
                          : t('settings.decryptPreview')}
                      </Button>
                    </div>
                  </FormField>
                </div>
              )}

              {pendingBackup && (
                <div className="rounded-xl border border-blue-200 dark:border-blue-900/70 bg-blue-50/40 dark:bg-blue-950/20 p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileJson className="size-4 text-blue-600 dark:text-blue-400 shrink-0" />
                      <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate font-mono">
                        {pendingBackup.fileName}
                      </span>
                      <Pill tone={pendingBackup.payload.includeCredentials ? 'warning' : 'info'}>
                        {pendingBackup.payload.includeCredentials
                          ? t('common.includesCredentials')
                          : t('settings.sanitizedBackup')}
                      </Pill>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                        {t('settings.exported')}
                        {new Date(pendingBackup.payload.exportedAt).toLocaleString(locale)}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPendingBackup(null)}
                        className="text-[11px] text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 cursor-pointer"
                      >
                        {t('settings.remove')}
                      </button>
                    </div>
                  </div>

                  {/* Preview Counts */}
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                    {[
                      {
                        label: t('settings.accounts'),
                        value: pendingBackup.payload.accounts.length,
                      },
                      {
                        label: t('common.syncRules'),
                        value: pendingBackup.payload.rules.length,
                      },
                      {
                        label: t('settings.mappings'),
                        value: pendingBackup.payload.mappings.length,
                      },
                      {
                        label: t('settings.snapshots'),
                        value: pendingBackup.payload.snapshots.length,
                      },
                      {
                        label: t('settings.reviews'),
                        value: pendingBackup.payload.reviews.length,
                      },
                      {
                        label: t('settings.trackCache'),
                        value: pendingBackup.payload.trackCatalogCache.length,
                      },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 px-2.5 py-2 text-center"
                      >
                        <div className="text-sm font-semibold font-mono text-slate-900 dark:text-zinc-100">
                          {stat.value}
                        </div>
                        <div className="text-[10.5px] text-slate-500 dark:text-zinc-400 mt-0.5">
                          {stat.label}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Import Mode Selector Cards */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setImportMode('merge')}
                      className={cn(
                        'rounded-xl border p-3 text-left transition-all cursor-pointer',
                        importMode === 'merge'
                          ? 'border-blue-500 bg-white dark:bg-zinc-900 ring-1 ring-blue-500/20'
                          : 'border-slate-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/50 hover:border-slate-300 dark:hover:border-zinc-700',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                          {t('settings.mergeImportRecommended')}
                        </span>
                        <Pill tone="success">{t('common.keepsExistingData')}</Pill>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">
                        {t('settings.mergesRulesMappingsAnd')}
                      </p>
                    </button>

                    <button
                      type="button"
                      onClick={() => setImportMode('replace')}
                      className={cn(
                        'rounded-xl border p-3 text-left transition-all cursor-pointer',
                        importMode === 'replace'
                          ? 'border-rose-500 bg-white dark:bg-zinc-900 ring-1 ring-rose-500/20'
                          : 'border-slate-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/50 hover:border-slate-300 dark:hover:border-zinc-700',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 flex items-center gap-1">
                          <ShieldAlert className="size-3.5 text-rose-500" />
                          {t('common.replaceRestore')}
                        </span>
                        <Pill tone="error">{t('common.clearsExistingData')}</Pill>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1 leading-relaxed">
                        {t('settings.clearsAllLocalAccounts')}
                      </p>
                    </button>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={importingBackup}
                      onClick={() => setPendingBackup(null)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant={importMode === 'replace' ? 'danger-soft' : 'primary'}
                      size="sm"
                      loading={importingBackup}
                      onClick={async () => {
                        if (!pendingBackup) return;
                        if (
                          importMode === 'replace' &&
                          !confirm(
                            t('settings.importInReplaceMode'),
                          )
                        ) {
                          return;
                        }
                        setImportingBackup(true);
                        try {
                          const res = await api.importBackup({
                            mode: importMode,
                            backup: pendingBackup.payload,
                          });
                          setImportResult(res);
                          setPendingBackup(null);
                          await onRefreshAll();
                          onNotify(res.message);
                        } catch (err) {
                          onNotify(err instanceof Error ? err.message : String(err), true);
                        } finally {
                          setImportingBackup(false);
                        }
                      }}
                    >
                      {!importingBackup && <Upload className="size-3.5" />}
                      {importingBackup
                        ? t('settings.importing')
                        : importMode === 'replace'
                          ? t('common.confirmReplaceRestore')
                          : t('settings.confirmMergeImport')}
                    </Button>
                  </div>
                </div>
              )}

              {importResult && (
                <AlertBanner
                  tone={importResult.accountsNeedingReauth > 0 ? 'warning' : 'success'}
                  title={t('settings.backupImportCompleted')}
                  description={localizeAlertMessage(importResult.message, isEn)}
                />
              )}
            </div>
          </CardBody>
        </Card>
        )}

        {/* Tab 5: Scheduled Auto-Backup Card */}
        {isAdmin && activeTab === 'auto-backup' && (
          <AutoBackupSection onRefreshAll={onRefreshAll} onNotify={onNotify} />
        )}

        {/* Tab 6: MCP Server Integration */}
        {isAdmin && activeTab === 'mcp' && <McpSettingsSection onNotify={onNotify} />}

        {/* Tab 7: Version, Updates & Copyright */}
        {activeTab === 'about' && (
          <AboutVersionSection
            versionStatus={versionStatus}
            onVersionStatusChange={onVersionStatusChange}
            onNotify={onNotify}
          />
        )}
      </div>
    </div>
  );
}
