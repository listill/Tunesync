import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  KeyRound,
  Loader2,
  Shield,
  Trash2,
  User,
  UserCheck,
  UserPlus,
  Users,
  UserX,
} from 'lucide-react';
import type { AuthStatusDto, UserDto, UserRole } from '@tunesync/shared';
import { api } from '../api';
import { Button, Card, CardBody, CardHeader, Input, Modal, Pill, Select, Switch } from './ui';
import { useI18n } from '../lib/i18n';

interface HouseholdUsersCardProps {
  authStatus: AuthStatusDto | null;
  onAuthStatusChange: (status: AuthStatusDto) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export function HouseholdUsersCard({
  authStatus,
  onAuthStatusChange,
  onNotify,
}: HouseholdUsersCardProps) {
  const { t } = useI18n();
  const isAdmin = (authStatus?.currentUser?.role ?? 'admin') === 'admin';
  const multiUserEnabled = Boolean(authStatus?.multiUserEnabled);

  const [users, setUsers] = useState<UserDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);

  // Create member form
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('member');
  const [creating, setCreating] = useState(false);

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<UserDto | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [savingReset, setSavingReset] = useState(false);

  // Member own password change
  const [myCurrentPwd, setMyCurrentPwd] = useState('');
  const [myNewPwd, setMyNewPwd] = useState('');
  const [changingOwnPwd, setChangingOwnPwd] = useState(false);

  const loadUsers = useCallback(async () => {
    if (!isAdmin) return;
    setLoading(true);
    try {
      const res = await api.listUsers();
      setUsers(res.users);
    } catch {
      // ignore if non-admin
    } finally {
      setLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers, multiUserEnabled]);

  const handleToggleMultiUser = async (next: boolean) => {
    setToggling(true);
    try {
      const res = await api.toggleMultiUser(next);
      onAuthStatusChange(res.status);
      onNotify(next ? t('household.enabledMsg') : t('household.disabledMsg'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setToggling(false);
    }
  };

  const handleCreateUser = async (e: FormEvent) => {
    e.preventDefault();
    if (!newUsername.trim() || !newDisplayName.trim() || !newPassword) return;
    setCreating(true);
    try {
      const created = await api.createUser({
        username: newUsername.trim(),
        displayName: newDisplayName.trim(),
        password: newPassword,
        role: newRole,
      });
      setUsers((prev) => [...prev, created]);
      setNewUsername('');
      setNewDisplayName('');
      setNewPassword('');
      setNewRole('member');
      onNotify(t('household.createdMsg', { name: created.displayName }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreating(false);
    }
  };

  const handleToggleDisabled = async (u: UserDto) => {
    try {
      const updated = await api.updateUser(u.id, { disabled: !u.disabled });
      setUsers((prev) => prev.map((x) => (x.id === u.id ? updated : x)));
      onNotify(
        updated.disabled
          ? t('household.memberDisabled', { name: u.displayName })
          : t('household.memberEnabled', { name: u.displayName }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetTarget || !resetPassword) return;
    setSavingReset(true);
    try {
      await api.updateUser(resetTarget.id, { password: resetPassword });
      onNotify(t('household.passwordResetMsg', { name: resetTarget.displayName }));
      setResetTarget(null);
      setResetPassword('');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingReset(false);
    }
  };

  const handleDeleteUser = async (u: UserDto) => {
    if (!window.confirm(t('household.deleteConfirm', { name: u.displayName }))) return;
    try {
      await api.deleteUser(u.id);
      setUsers((prev) => prev.filter((x) => x.id !== u.id));
      onNotify(t('household.deletedMsg', { name: u.displayName }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleChangeOwnPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!myCurrentPwd || !myNewPwd) return;
    setChangingOwnPwd(true);
    try {
      await api.changeOwnPassword({ currentPassword: myCurrentPwd, newPassword: myNewPwd });
      setMyCurrentPwd('');
      setMyNewPwd('');
      onNotify(t('household.ownPasswordUpdated'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setChangingOwnPwd(false);
    }
  };

  if (!isAdmin) {
    return (
      <Card>
        <CardHeader
          icon={<KeyRound className="size-4 text-blue-600 dark:text-blue-400" />}
          title={t('household.changeOwnPasswordTitle')}
          description={t('household.signedInAs', {
            name: authStatus?.currentUser?.displayName ?? '',
            username: authStatus?.currentUser?.username ?? '',
          })}
        />
        <CardBody>
          <form onSubmit={handleChangeOwnPassword} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                {t('household.currentPassword')}
              </div>
              <Input
                type="password"
                value={myCurrentPwd}
                onChange={(e) => setMyCurrentPwd(e.target.value)}
                required
              />
            </div>
            <div>
              <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                {t('household.newPassword')}
              </div>
              <Input
                type="password"
                value={myNewPwd}
                onChange={(e) => setMyNewPwd(e.target.value)}
                minLength={6}
                required
              />
            </div>
            <div>
              <Button variant="primary" size="sm" type="submit" disabled={changingOwnPwd}>
                {changingOwnPwd ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />}
                {t('household.updatePasswordBtn')}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader
        icon={<Users className="size-4 text-blue-600 dark:text-blue-400" />}
        title={t('household.title')}
        description={t('household.description')}
        action={
          <div className="flex items-center gap-2.5">
            <Pill tone={multiUserEnabled ? 'success' : 'neutral'}>
              {multiUserEnabled ? t('common.enabled') : t('common.disabled')}
            </Pill>
            <Switch
              checked={multiUserEnabled}
              disabled={toggling || !authStatus?.enabled}
              onChange={(checked) => void handleToggleMultiUser(checked)}
              aria-label={t('household.title')}
            />
          </div>
        }
      />

      <CardBody className="space-y-5">
        {!authStatus?.enabled && (
          <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50/80 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 rounded-lg px-3.5 py-2.5">
            {t('household.requirePasswordHint')}
          </div>
        )}

        {/* Member list */}
        <div className="space-y-2">
          <div className="flex items-center justify-between px-3 py-2.5 rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/50">
            <div className="flex items-center gap-2.5 min-w-0">
              <Shield className="size-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">Admin</div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 font-mono">@admin</div>
              </div>
              <Pill tone="info">{t('household.roleAdmin')}</Pill>
            </div>
            <Pill tone="success">{t('household.activeStatus')}</Pill>
          </div>

          {loading ? (
            <div className="py-4 text-xs text-slate-400 flex items-center justify-center gap-1.5">
              <Loader2 className="size-3.5 animate-spin" />
              {t('common.loading')}
            </div>
          ) : (
            users.map((u) => (
              <div
                key={u.id}
                className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg border border-slate-200 dark:border-zinc-800"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  {u.role === 'admin' ? (
                    <Shield className="size-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  ) : (
                    <User className="size-4 text-slate-400 dark:text-zinc-500 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                      {u.displayName}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-zinc-400 font-mono truncate">
                      @{u.username}
                    </div>
                  </div>
                  <Pill tone={u.role === 'admin' ? 'info' : 'neutral'}>
                    {u.role === 'admin' ? t('household.roleAdmin') : t('household.roleMember')}
                  </Pill>
                  {u.disabled && <Pill tone="warning">{t('household.disabledStatus')}</Pill>}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setResetTarget(u);
                      setResetPassword('');
                    }}
                    title={t('household.resetPasswordBtn')}
                  >
                    <KeyRound className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleToggleDisabled(u)}
                    title={u.disabled ? t('household.enableMember') : t('household.disableMember')}
                  >
                    {u.disabled ? (
                      <UserCheck className="size-3.5 text-emerald-600" />
                    ) : (
                      <UserX className="size-3.5 text-amber-600" />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleDeleteUser(u)}
                    title={t('common.delete')}
                  >
                    <Trash2 className="size-3.5 text-rose-500" />
                  </Button>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Add member form */}
        <form
          onSubmit={handleCreateUser}
          className="border-t border-slate-200/70 dark:border-zinc-800 pt-4 space-y-3"
        >
          <div className="text-xs font-medium text-slate-700 dark:text-zinc-300">
            {t('household.addMemberTitle')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 items-center">
            <Input
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder={t('household.newUsernamePlaceholder')}
              required
            />
            <Input
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              placeholder={t('household.newDisplayNamePlaceholder')}
              required
            />
            <Input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder={t('household.newPasswordPlaceholder')}
              minLength={6}
              required
            />
            <Select
              size="sm"
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as UserRole)}
            >
              <option value="member">{t('household.roleMember')}</option>
              <option value="admin">{t('household.roleAdmin')}</option>
            </Select>
            <Button
              variant="primary"
              size="sm"
              type="submit"
              disabled={creating || !newUsername.trim() || !newDisplayName.trim() || newPassword.length < 6}
            >
              {creating ? <Loader2 className="size-3.5 animate-spin" /> : <UserPlus className="size-3.5" />}
              {t('household.addMemberBtn')}
            </Button>
          </div>
        </form>
      </CardBody>

      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={t('household.resetPasswordTitle', { name: resetTarget?.displayName ?? '' })}
      >
        <form onSubmit={handleResetPassword} className="space-y-4">
          <Input
            type="password"
            value={resetPassword}
            onChange={(e) => setResetPassword(e.target.value)}
            placeholder={t('household.newPasswordPlaceholder')}
            minLength={6}
            required
          />
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" type="button" onClick={() => setResetTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" size="sm" type="submit" disabled={savingReset || resetPassword.length < 6}>
              {savingReset ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />}
              {t('household.updatePasswordBtn')}
            </Button>
          </div>
        </form>
      </Modal>
    </Card>
  );
}
