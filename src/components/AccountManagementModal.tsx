import React, { useState, useEffect, useCallback } from 'react';
import {
  User as UserIcon,
  Shield,
  Laptop,
  Trash2,
  KeyRound,
  LogOut,
  Search,
  UserPlus,
  Ban,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { Badge, Button, Card, ConfirmModal, Input, Modal, SegmentedTabs, Select } from './ui/index.js';
import { authClient, listActiveSessions, revokeOtherActiveSessions, signOutCleanly } from '../lib/authClient.js';

export interface AccountModalUser {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  createdAt?: Date | string;
}

interface SessionItem {
  id: string;
  token: string;
  userId: string;
  expiresAt: Date | string;
  createdAt: Date | string;
  updatedAt: Date | string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

interface AdminUserItem {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  createdAt?: Date | string;
}

type AccountTab = 'PROFILE' | 'SESSIONS' | 'DELETE' | 'ADMIN';

interface AccountManagementModalProps {
  isOpen: boolean;
  onClose: () => void;
  user: AccountModalUser;
  currentSessionId?: string | null;
  onSessionUpdated: () => void | Promise<void>;
  onSignedOut: () => void | Promise<void>;
  onAccountDeleted: () => void | Promise<void>;
  onShowToast?: (message: string, type?: 'success' | 'info' | 'danger') => void;
}

function parseUserAgent(ua?: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = ua.includes('Edg/')
    ? 'Edge'
    : ua.includes('Chrome/')
    ? 'Chrome'
    : ua.includes('Firefox/')
    ? 'Firefox'
    : ua.includes('Safari/')
    ? 'Safari'
    : 'Browser';

  const os = ua.includes('iPhone') || ua.includes('iPad')
    ? 'iOS'
    : ua.includes('Android')
    ? 'Android'
    : ua.includes('Mac OS X')
    ? 'macOS'
    : ua.includes('Windows')
    ? 'Windows'
    : ua.includes('Linux')
    ? 'Linux'
    : 'Device';

  return `${browser} · ${os}`;
}

function formatDateTime(val?: Date | string | null): string {
  if (!val) return '—';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getInitials(name: string, email: string): string {
  const source = (name || email || 'U').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export const AccountManagementModal: React.FC<AccountManagementModalProps> = ({
  isOpen,
  onClose,
  user,
  currentSessionId,
  onSessionUpdated,
  onSignedOut,
  onAccountDeleted,
  onShowToast,
}) => {
  const isAdmin = String(user.role || 'user').toLowerCase() === 'admin';
  const [activeTab, setActiveTab] = useState<AccountTab>('PROFILE');

  // Profile & password state
  const [displayName, setDisplayName] = useState<string>(user.name || '');
  const [isSavingProfile, setIsSavingProfile] = useState<boolean>(false);
  const [profileMessage, setProfileMessage] = useState<{ text: string; type: 'success' | 'danger' } | null>(null);

  const [currentPassword, setCurrentPassword] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmNewPassword, setConfirmNewPassword] = useState<string>('');
  const [revokeOthersOnPwChange, setRevokeOthersOnPwChange] = useState<boolean>(true);
  const [isChangingPassword, setIsChangingPassword] = useState<boolean>(false);
  const [passwordMessage, setPasswordMessage] = useState<{ text: string; type: 'success' | 'danger' } | null>(null);

  // Active sessions state
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [isLoadingSessions, setIsLoadingSessions] = useState<boolean>(false);
  const [revokingToken, setRevokingToken] = useState<string | null>(null);
  const [isRevokingAllOthers, setIsRevokingAllOthers] = useState<boolean>(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  // Delete account state
  const [deleteConfirmPhrase, setDeleteConfirmPhrase] = useState<string>('');
  const [deletePassword, setDeletePassword] = useState<string>('');
  const [isDeletingAccount, setIsDeletingAccount] = useState<boolean>(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Admin panel state
  const [adminUsers, setAdminUsers] = useState<AdminUserItem[]>([]);
  const [adminUsersTotal, setAdminUsersTotal] = useState<number>(0);
  const [isLoadingUsers, setIsLoadingUsers] = useState<boolean>(false);
  const [adminError, setAdminError] = useState<string | null>(null);
  const [userSearch, setUserSearch] = useState<string>('');
  const [roleFilter, setRoleFilter] = useState<'ALL' | 'admin' | 'user' | 'BANNED'>('ALL');
  const [showCreateUser, setShowCreateUser] = useState<boolean>(false);
  const [newUserName, setNewUserName] = useState<string>('');
  const [newUserEmail, setNewUserEmail] = useState<string>('');
  const [newUserPassword, setNewUserPassword] = useState<string>('');
  const [newUserRole, setNewUserRole] = useState<'user' | 'admin'>('user');
  const [isCreatingUser, setIsCreatingUser] = useState<boolean>(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<AdminUserItem | null>(null);
  const [banningUser, setBanningUser] = useState<AdminUserItem | null>(null);
  const [banReasonInput, setBanReasonInput] = useState<string>('');
  const [confirmRevokeUser, setConfirmRevokeUser] = useState<AdminUserItem | null>(null);
  const [confirmRevokeSession, setConfirmRevokeSession] = useState<SessionItem | null>(null);
  const [isConfirmingRevokeOthers, setIsConfirmingRevokeOthers] = useState<boolean>(false);
  const [isConfirmingDeleteAccount, setIsConfirmingDeleteAccount] = useState<boolean>(false);

  useEffect(() => {
    setDisplayName(user.name || '');
  }, [user.name]);

  useEffect(() => {
    if (!isOpen) {
      setProfileMessage(null);
      setPasswordMessage(null);
      setDeleteError(null);
      setAdminError(null);
      setConfirmDeleteUser(null);
      setBanningUser(null);
      setBanReasonInput('');
      setConfirmRevokeUser(null);
      setConfirmRevokeSession(null);
      setIsConfirmingRevokeOthers(false);
      setIsConfirmingDeleteAccount(false);
      return;
    }
    if (!isAdmin && activeTab === 'ADMIN') {
      setActiveTab('PROFILE');
    }
  }, [isOpen, isAdmin, activeTab]);

  const loadSessions = useCallback(async () => {
    setIsLoadingSessions(true);
    setSessionsError(null);
    try {
      const res = await listActiveSessions();
      if (res.error) {
        setSessionsError(res.error.message || 'Unable to load active sessions.');
      } else {
        setSessions(Array.isArray(res.data) ? (res.data as SessionItem[]) : []);
      }
    } catch (err: unknown) {
      setSessionsError(err instanceof Error ? err.message : 'Unable to load active sessions.');
    } finally {
      setIsLoadingSessions(false);
    }
  }, []);

  const loadAdminUsers = useCallback(async () => {
    if (!isAdmin) return;
    setIsLoadingUsers(true);
    setAdminError(null);
    try {
      const query: {
        limit: number;
        offset: number;
        searchValue?: string;
        searchField?: 'email' | 'name';
        searchOperator?: 'contains';
      } = {
        limit: 100,
        offset: 0,
      };
      if (userSearch.trim()) {
        query.searchValue = userSearch.trim();
        query.searchField = userSearch.includes('@') ? 'email' : 'name';
        query.searchOperator = 'contains';
      }
      const res = await authClient.admin.listUsers({ query });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to load users.');
      } else {
        const users = (res.data?.users ?? []) as AdminUserItem[];
        setAdminUsers(users);
        setAdminUsersTotal(Number(res.data?.total ?? users.length));
      }
    } catch (err: unknown) {
      setAdminError(err instanceof Error ? err.message : 'Failed to load users.');
    } finally {
      setIsLoadingUsers(false);
    }
  }, [isAdmin, userSearch]);

  useEffect(() => {
    if (!isOpen) return;
    if (activeTab === 'SESSIONS') {
      void loadSessions();
    } else if (activeTab === 'ADMIN' && isAdmin) {
      void loadAdminUsers();
    }
  }, [isOpen, activeTab, isAdmin, loadSessions, loadAdminUsers]);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileMessage(null);
    const clean = displayName.trim();
    if (clean.length < 2) {
      setProfileMessage({ text: 'Display name must be at least 2 characters.', type: 'danger' });
      return;
    }

    setIsSavingProfile(true);
    try {
      const res = await authClient.updateUser({ name: clean });
      if (res.error) {
        setProfileMessage({ text: res.error.message || 'Could not update profile.', type: 'danger' });
        return;
      }
      setProfileMessage({ text: 'Profile updated.', type: 'success' });
      await onSessionUpdated();
      onShowToast?.('Profile updated.', 'success');
    } catch (err: unknown) {
      setProfileMessage({
        text: err instanceof Error ? err.message : 'Could not update profile.',
        type: 'danger',
      });
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordMessage(null);
    if (!currentPassword) {
      setPasswordMessage({ text: 'Enter your current password.', type: 'danger' });
      return;
    }
    if (newPassword.length < 8) {
      setPasswordMessage({ text: 'New password must be at least 8 characters.', type: 'danger' });
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setPasswordMessage({ text: 'New passwords do not match.', type: 'danger' });
      return;
    }

    setIsChangingPassword(true);
    try {
      const res = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: revokeOthersOnPwChange,
      });
      if (res.error) {
        setPasswordMessage({
          text: res.error.message || 'Password change failed. Check your current password.',
          type: 'danger',
        });
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordMessage({ text: 'Password updated cleanly.', type: 'success' });
      onShowToast?.('Password updated.', 'success');
    } catch (err: unknown) {
      setPasswordMessage({
        text: err instanceof Error ? err.message : 'Password change failed.',
        type: 'danger',
      });
    } finally {
      setIsChangingPassword(false);
    }
  };

  const handleRevokeSession = async (token: string, isCurrent: boolean) => {
    setRevokingToken(token);
    setSessionsError(null);
    try {
      const res = await authClient.revokeSession({ token });
      if (res.error) {
        setSessionsError(res.error.message || 'Failed to revoke session.');
        return;
      }
      if (isCurrent) {
        await onSignedOut();
        return;
      }
      await loadSessions();
      onShowToast?.('Device session signed out.', 'success');
    } finally {
      setRevokingToken(null);
    }
  };

  const handleRevokeOtherSessions = async () => {
    setIsRevokingAllOthers(true);
    setSessionsError(null);
    try {
      const res = await revokeOtherActiveSessions();
      if (res.error) {
        setSessionsError(res.error.message || 'Failed to sign out other devices.');
        return;
      }
      await loadSessions();
      onShowToast?.('Signed out all other devices.', 'success');
    } finally {
      setIsRevokingAllOthers(false);
    }
  };

  const handleDeleteAccountSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setDeleteError(null);
    if (deleteConfirmPhrase.trim().toUpperCase() !== 'DELETE') {
      setDeleteError('Type DELETE to confirm account deletion.');
      return;
    }
    if (!deletePassword) {
      setDeleteError('Enter your current password to verify deletion.');
      return;
    }
    setIsConfirmingDeleteAccount(true);
  };

  const executeDeleteAccount = async () => {
    setDeleteError(null);
    setIsDeletingAccount(true);
    try {
      const res = await authClient.deleteUser({ password: deletePassword });
      if (res.error) {
        setDeleteError(res.error.message || 'Unable to delete account. Verify your password.');
        setIsConfirmingDeleteAccount(false);
        return;
      }
      setIsConfirmingDeleteAccount(false);
      onShowToast?.('Account permanently deleted.', 'info');
      await onAccountDeleted();
    } catch (err: unknown) {
      setDeleteError(err instanceof Error ? err.message : 'Unable to delete account.');
      setIsConfirmingDeleteAccount(false);
    } finally {
      setIsDeletingAccount(false);
    }
  };

  const handleCreateAdminUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminError(null);
    if (newUserName.trim().length < 2) {
      setAdminError('Name must be at least 2 characters.');
      return;
    }
    if (!newUserEmail.trim().includes('@')) {
      setAdminError('Enter a valid email address.');
      return;
    }
    if (newUserPassword.length < 8) {
      setAdminError('Password must be at least 8 characters.');
      return;
    }

    setIsCreatingUser(true);
    try {
      const res = await authClient.admin.createUser({
        name: newUserName.trim(),
        email: newUserEmail.trim().toLowerCase(),
        password: newUserPassword,
        role: newUserRole,
      });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to create user.');
        return;
      }
      setNewUserName('');
      setNewUserEmail('');
      setNewUserPassword('');
      setNewUserRole('user');
      setShowCreateUser(false);
      await loadAdminUsers();
      onShowToast?.('User account created.', 'success');
    } finally {
      setIsCreatingUser(false);
    }
  };

  const handleToggleUserRole = async (target: AdminUserItem) => {
    const nextRole = String(target.role || 'user').toLowerCase() === 'admin' ? 'user' : 'admin';
    setBusyUserId(target.id);
    setAdminError(null);
    try {
      const res = await authClient.admin.setRole({
        userId: target.id,
        role: nextRole,
      });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to update role.');
        return;
      }
      await loadAdminUsers();
      onShowToast?.(`Updated ${target.name} to ${nextRole}.`, 'success');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleBanUser = async (target: AdminUserItem) => {
    setBusyUserId(target.id);
    setAdminError(null);
    try {
      const res = await authClient.admin.banUser({
        userId: target.id,
        banReason: banReasonInput.trim() || 'Suspended by administrator',
      });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to suspend user.');
        return;
      }
      setBanningUser(null);
      setBanReasonInput('');
      await loadAdminUsers();
      onShowToast?.(`${target.name} suspended.`, 'info');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleUnbanUser = async (target: AdminUserItem) => {
    setBusyUserId(target.id);
    setAdminError(null);
    try {
      const res = await authClient.admin.unbanUser({ userId: target.id });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to reactivate user.');
        return;
      }
      await loadAdminUsers();
      onShowToast?.(`${target.name} reactivated.`, 'success');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRevokeUserSessions = async (target: AdminUserItem) => {
    setBusyUserId(target.id);
    setAdminError(null);
    try {
      const res = await authClient.admin.revokeUserSessions({ userId: target.id });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to revoke user sessions.');
        return;
      }
      onShowToast?.(`Revoked all sessions for ${target.name}.`, 'success');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRemoveAdminUser = async (target: AdminUserItem) => {
    setBusyUserId(target.id);
    setAdminError(null);
    try {
      const res = await authClient.admin.removeUser({ userId: target.id });
      if (res.error) {
        setAdminError(res.error.message || 'Failed to delete user.');
        return;
      }
      setConfirmDeleteUser(null);
      await loadAdminUsers();
      onShowToast?.(`Deleted ${target.email}.`, 'info');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSignOutClick = async () => {
    await signOutCleanly();
    await onSignedOut();
  };

  const filteredAdminUsers = adminUsers.filter((u) => {
    const r = String(u.role || 'user').toLowerCase();
    if (roleFilter === 'admin' && r !== 'admin') return false;
    if (roleFilter === 'user' && r !== 'user') return false;
    if (roleFilter === 'BANNED' && !u.banned) return false;
    return true;
  });

  const tabItems = [
    { id: 'PROFILE' as AccountTab, label: 'Profile & Security' },
    { id: 'SESSIONS' as AccountTab, label: 'Sessions' },
    ...(isAdmin ? [{ id: 'ADMIN' as AccountTab, label: 'Admin Users' }] : []),
    { id: 'DELETE' as AccountTab, label: 'Delete Account' },
  ];

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Account"
      subtitle={`${user.email} · ${isAdmin ? 'Administrator' : 'Member'}`}
      icon={<UserIcon className="w-4 h-4" />}
      maxWidth={activeTab === 'ADMIN' ? 'max-w-3xl' : 'max-w-xl'}
      mobileSheet
      headerActions={
        <Button variant="subtle" size="xs" onClick={() => void handleSignOutClick()}>
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign Out</span>
        </Button>
      }
    >
      <div className="space-y-3.5">
        <SegmentedTabs<AccountTab>
          items={tabItems}
          value={activeTab}
          onChange={setActiveTab}
          variant="subtle"
          size="xs"
          fullWidth
          ariaLabel="Account sections"
        />

        {activeTab === 'PROFILE' && (
          <div className="space-y-3">
            {/* Identity Summary */}
            <Card surface="elevated" padding="sm" radius="2xl">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-theme-primary-subtle text-theme-primary font-bold text-sm flex items-center justify-center shrink-0">
                    {getInitials(user.name, user.email)}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-theme-main truncate">{user.name}</div>
                    <div className="text-xs text-theme-sub truncate">
                      {user.email} · {isAdmin ? 'Admin' : 'Standard User'}
                    </div>
                  </div>
                </div>
                <Badge variant={isAdmin ? 'accent' : 'default'} size="xs">
                  {isAdmin ? 'ADMIN' : 'USER'}
                </Badge>
              </div>
            </Card>

            {/* Profile Edit Form */}
            <Card surface="elevated" padding="sm" radius="2xl" className="space-y-2.5">
              <h4 className="text-sm font-semibold text-theme-main">Edit Profile</h4>
              {profileMessage && (
                <div
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 ${
                    profileMessage.type === 'success'
                      ? 'bg-emerald-500/12 text-theme-success'
                      : 'bg-rose-500/12 text-theme-danger'
                  }`}
                >
                  {profileMessage.type === 'success' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{profileMessage.text}</span>
                </div>
              )}
              <form onSubmit={handleSaveProfile} className="space-y-2.5">
                <div className="space-y-1">
                  <label htmlFor="account-display-name" className="text-xs text-theme-sub font-medium block">
                    Display Name
                  </label>
                  <Input
                    id="account-display-name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Your display name"
                    inputSize="sm"
                    disabled={isSavingProfile}
                  />
                </div>
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" size="sm" disabled={isSavingProfile}>
                    <span>{isSavingProfile ? 'Saving...' : 'Save Name'}</span>
                  </Button>
                </div>
              </form>
            </Card>

            {/* Change Password Form */}
            <Card surface="elevated" padding="sm" radius="2xl" className="space-y-2.5">
              <div className="flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-theme-primary shrink-0" />
                <h4 className="text-sm font-semibold text-theme-main">Change Password</h4>
              </div>
              {passwordMessage && (
                <div
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 ${
                    passwordMessage.type === 'success'
                      ? 'bg-emerald-500/12 text-theme-success'
                      : 'bg-rose-500/12 text-theme-danger'
                  }`}
                >
                  {passwordMessage.type === 'success' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{passwordMessage.text}</span>
                </div>
              )}
              <form onSubmit={handleChangePassword} className="space-y-2">
                <Input
                  type="password"
                  autoComplete="current-password"
                  placeholder="Current password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  inputSize="sm"
                  disabled={isChangingPassword}
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    type="password"
                    autoComplete="new-password"
                    placeholder="New password (min 8 chars)"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    inputSize="sm"
                    disabled={isChangingPassword}
                  />
                  <Input
                    type="password"
                    autoComplete="new-password"
                    placeholder="Confirm new password"
                    value={confirmNewPassword}
                    onChange={(e) => setConfirmNewPassword(e.target.value)}
                    inputSize="sm"
                    disabled={isChangingPassword}
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-theme-sub cursor-pointer select-none pt-0.5">
                  <input
                    type="checkbox"
                    checked={revokeOthersOnPwChange}
                    onChange={(e) => setRevokeOthersOnPwChange(e.target.checked)}
                    className="h-3.5 w-3.5 rounded-sm border-theme accent-[var(--accent-default)]"
                  />
                  <span>Sign out other active devices after password change</span>
                </label>
                <div className="flex justify-end">
                  <Button type="submit" variant="secondary" size="sm" disabled={isChangingPassword}>
                    <span>{isChangingPassword ? 'Updating...' : 'Update Password'}</span>
                  </Button>
                </div>
              </form>
            </Card>
          </div>
        )}

        {activeTab === 'SESSIONS' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs text-theme-sub">
                Signed-in browsers and devices for this account
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="subtle"
                  size="xs"
                  onClick={() => void loadSessions()}
                  disabled={isLoadingSessions}
                >
                  <RefreshCw className={`w-3 h-3 ${isLoadingSessions ? 'animate-spin' : ''}`} />
                  <span>Refresh</span>
                </Button>
                {sessions.length > 1 && (
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => setIsConfirmingRevokeOthers(true)}
                    disabled={isRevokingAllOthers}
                  >
                    <span>{isRevokingAllOthers ? 'Signing out...' : 'Sign Out Others'}</span>
                  </Button>
                )}
              </div>
            </div>

            {sessionsError && (
              <div className="px-2.5 py-1.5 rounded-lg bg-rose-500/12 text-theme-danger text-xs font-medium">
                {sessionsError}
              </div>
            )}

            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              {isLoadingSessions ? (
                <div className="p-4 text-xs text-theme-dim">Loading active sessions...</div>
              ) : sessions.length === 0 ? (
                <div className="p-4 text-xs text-theme-dim">No active sessions found.</div>
              ) : (
                <div className="divide-y divide-[var(--border-subdued)]">
                  {sessions.map((s) => {
                    const isCurrent = Boolean(currentSessionId && s.id === currentSessionId);
                    return (
                      <div key={s.id} className="px-3.5 py-2.5 flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Laptop className="w-4 h-4 text-theme-sub shrink-0" />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-sm font-medium text-theme-main truncate">
                                {parseUserAgent(s.userAgent)}
                              </span>
                              {isCurrent && (
                                <Badge variant="accent" size="xs">
                                  Current
                                </Badge>
                              )}
                            </div>
                            <div className="text-2xs text-theme-dim tabular-nums truncate">
                              {s.ipAddress || 'IP unavailable'} · Active {formatDateTime(s.updatedAt || s.createdAt)} · Expires{' '}
                              {formatDateTime(s.expiresAt)}
                            </div>
                          </div>
                        </div>
                        <Button
                          variant={isCurrent ? 'subtle' : 'secondary'}
                          size="xs"
                          disabled={revokingToken === s.token}
                          onClick={() => setConfirmRevokeSession(s)}
                        >
                          <span>
                            {revokingToken === s.token
                              ? 'Revoking...'
                              : isCurrent
                              ? 'Sign Out'
                              : 'Revoke'}
                          </span>
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>
        )}

        {activeTab === 'ADMIN' && isAdmin && (
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex-1 flex items-center gap-2">
                <Input
                  placeholder="Search users by name or email..."
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  leftIcon={<Search className="w-3.5 h-3.5" />}
                  onClear={() => setUserSearch('')}
                  inputSize="sm"
                />
                <Select
                  aria-label="Filter users by role"
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value as typeof roleFilter)}
                  selectSize="sm"
                  options={[
                    { value: 'ALL', label: `All (${adminUsersTotal})` },
                    { value: 'admin', label: 'Admins' },
                    { value: 'user', label: 'Standard Users' },
                    { value: 'BANNED', label: 'Suspended' },
                  ]}
                />
              </div>
              <Button
                variant={showCreateUser ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => setShowCreateUser((v) => !v)}
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>{showCreateUser ? 'Cancel' : 'Create User'}</span>
              </Button>
            </div>

            {adminError && (
              <div className="px-2.5 py-1.5 rounded-lg bg-rose-500/12 text-theme-danger text-xs font-medium">
                {adminError}
              </div>
            )}

            {showCreateUser && (
              <Card surface="elevated" padding="sm" radius="2xl" className="space-y-2.5">
                <h4 className="text-sm font-semibold text-theme-main">Add User Account</h4>
                <form onSubmit={handleCreateAdminUser} className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    placeholder="Full name"
                    value={newUserName}
                    onChange={(e) => setNewUserName(e.target.value)}
                    inputSize="sm"
                    disabled={isCreatingUser}
                  />
                  <Input
                    type="email"
                    placeholder="Email address"
                    value={newUserEmail}
                    onChange={(e) => setNewUserEmail(e.target.value)}
                    inputSize="sm"
                    disabled={isCreatingUser}
                  />
                  <Input
                    type="password"
                    placeholder="Password (min 8 chars)"
                    value={newUserPassword}
                    onChange={(e) => setNewUserPassword(e.target.value)}
                    inputSize="sm"
                    disabled={isCreatingUser}
                  />
                  <div className="flex items-center gap-2">
                    <Select
                      aria-label="New user role"
                      value={newUserRole}
                      onChange={(e) => setNewUserRole(e.target.value as 'user' | 'admin')}
                      selectSize="sm"
                      containerClassName="flex-1"
                      options={[
                        { value: 'user', label: 'Standard User' },
                        { value: 'admin', label: 'Administrator' },
                      ]}
                    />
                    <Button type="submit" variant="primary" size="sm" disabled={isCreatingUser}>
                      <span>{isCreatingUser ? 'Adding...' : 'Add'}</span>
                    </Button>
                  </div>
                </form>
              </Card>
            )}

            <Card surface="elevated" padding="none" radius="2xl" className="overflow-hidden">
              {isLoadingUsers ? (
                <div className="p-4 text-xs text-theme-dim">Loading user directory...</div>
              ) : filteredAdminUsers.length === 0 ? (
                <div className="p-4 text-xs text-theme-dim">No users match the current filter.</div>
              ) : (
                <div className="divide-y divide-[var(--border-subdued)] max-h-[21rem] overflow-y-auto">
                  {filteredAdminUsers.map((u) => {
                    const isSelf = u.id === user.id;
                    const rowIsAdmin = String(u.role || 'user').toLowerCase() === 'admin';
                    const isBusy = busyUserId === u.id;

                    return (
                      <div key={u.id} className="px-3.5 py-2.5 space-y-2">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-sm font-semibold text-theme-main truncate">
                                {u.name}
                              </span>
                              <Badge variant={rowIsAdmin ? 'accent' : 'default'} size="xs">
                                {rowIsAdmin ? 'ADMIN' : 'USER'}
                              </Badge>
                              {u.banned && (
                                <Badge variant="danger" size="xs">
                                  SUSPENDED
                                </Badge>
                              )}
                              {isSelf && (
                                <span className="text-2xs text-theme-dim">(You)</span>
                              )}
                            </div>
                            <div className="text-xs text-theme-sub truncate">
                              {u.email}
                              {u.banReason ? ` · Reason: ${u.banReason}` : ''}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                            <Button
                              variant="subtle"
                              size="xs"
                              disabled={isSelf || isBusy}
                              onClick={() => void handleToggleUserRole(u)}
                              title={isSelf ? 'Cannot change your own role' : 'Toggle admin role'}
                            >
                              <Shield className="w-3 h-3" />
                              <span>{rowIsAdmin ? 'Make User' : 'Make Admin'}</span>
                            </Button>

                            {u.banned ? (
                              <Button
                                variant="secondary"
                                size="xs"
                                disabled={isSelf || isBusy}
                                onClick={() => void handleUnbanUser(u)}
                              >
                                <span>Unban</span>
                              </Button>
                            ) : (
                              <Button
                                variant="subtle"
                                size="xs"
                                disabled={isSelf || isBusy}
                                onClick={() => {
                                  setBanningUser(u);
                                  setBanReasonInput('');
                                }}
                              >
                                <Ban className="w-3 h-3" />
                                <span>Ban</span>
                              </Button>
                            )}

                            <Button
                              variant="subtle"
                              size="xs"
                              disabled={isBusy}
                              onClick={() => setConfirmRevokeUser(u)}
                              title="Revoke all active sessions for this user"
                            >
                              <span>Revoke Sessions</span>
                            </Button>

                            <Button
                              variant="subtle"
                              size="xs"
                              disabled={isSelf || isBusy}
                              onClick={() => setConfirmDeleteUser(u)}
                              title={isSelf ? 'Use Delete Account tab to delete your own account' : 'Delete user'}
                            >
                              <Trash2 className="w-3 h-3 text-theme-danger" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>
        )}

        {activeTab === 'DELETE' && (
          <Card surface="elevated" padding="md" radius="2xl" className="space-y-3">
            <div className="flex items-start gap-2.5">
              <Trash2 className="w-4 h-4 text-theme-danger shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h4 className="text-sm font-semibold text-theme-main">Delete Account Permanently</h4>
                <p className="text-xs text-theme-sub leading-relaxed">
                  Deleting your account permanently removes your profile, active sessions, saved preferences, and personal bet slips. This action cannot be undone.
                </p>
              </div>
            </div>

            {deleteError && (
              <div className="px-2.5 py-1.5 rounded-lg bg-rose-500/12 text-theme-danger text-xs font-medium">
                {deleteError}
              </div>
            )}

            <form onSubmit={handleDeleteAccountSubmit} className="space-y-2.5">
              <div className="space-y-1">
                <label htmlFor="delete-confirm-phrase" className="text-xs text-theme-sub font-medium block">
                  Type DELETE to confirm
                </label>
                <Input
                  id="delete-confirm-phrase"
                  placeholder="DELETE"
                  value={deleteConfirmPhrase}
                  onChange={(e) => setDeleteConfirmPhrase(e.target.value)}
                  inputSize="sm"
                  disabled={isDeletingAccount}
                />
              </div>

              <div className="space-y-1">
                <label htmlFor="delete-confirm-password" className="text-xs text-theme-sub font-medium block">
                  Current Password
                </label>
                <Input
                  id="delete-confirm-password"
                  type="password"
                  autoComplete="current-password"
                  placeholder="Enter current password"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                  inputSize="sm"
                  disabled={isDeletingAccount}
                />
              </div>

              <div className="flex justify-end pt-1">
                <Button
                  type="submit"
                  variant="danger"
                  size="sm"
                  disabled={
                    isDeletingAccount ||
                    deleteConfirmPhrase.trim().toUpperCase() !== 'DELETE' ||
                    !deletePassword
                  }
                >
                  <span>{isDeletingAccount ? 'Deleting Account...' : 'Delete My Account'}</span>
                </Button>
              </div>
            </form>
          </Card>
        )}
      </div>

      <ConfirmModal
        isOpen={Boolean(confirmDeleteUser)}
        onClose={() => setConfirmDeleteUser(null)}
        onConfirm={async () => {
          if (confirmDeleteUser) await handleRemoveAdminUser(confirmDeleteUser);
        }}
        title="Delete User Account"
        subtitle="This action cannot be undone"
        variant="danger"
        confirmLabel="Delete User"
        confirmingLabel="Deleting..."
        isConfirming={Boolean(confirmDeleteUser && busyUserId === confirmDeleteUser.id)}
        message="Permanently delete this user account, active sessions, and personal records?"
        details={
          confirmDeleteUser ? (
            <div className="flex flex-col gap-0.5">
              <span className="font-semibold text-theme-main">{confirmDeleteUser.name}</span>
              <span className="text-theme-sub">{confirmDeleteUser.email}</span>
            </div>
          ) : undefined
        }
      />

      <ConfirmModal
        isOpen={Boolean(banningUser)}
        onClose={() => {
          setBanningUser(null);
          setBanReasonInput('');
        }}
        onConfirm={async () => {
          if (banningUser) await handleBanUser(banningUser);
        }}
        title="Suspend User Account"
        variant="danger"
        icon={<Ban className="w-4 h-4 text-theme-danger" />}
        confirmIcon={<Ban className="w-3.5 h-3.5 shrink-0" />}
        confirmLabel="Suspend User"
        confirmingLabel="Suspending..."
        isConfirming={Boolean(banningUser && busyUserId === banningUser.id)}
        message={
          banningUser
            ? `Block ${banningUser.name} (${banningUser.email}) from signing in until reactivated?`
            : ''
        }
      >
        <div className="space-y-1">
          <label htmlFor="modal-ban-reason-input" className="text-xs font-medium text-theme-sub block">
            Suspension reason (optional)
          </label>
          <Input
            id="modal-ban-reason-input"
            placeholder="Optional suspension reason..."
            value={banReasonInput}
            onChange={(e) => setBanReasonInput(e.target.value)}
            inputSize="sm"
            disabled={Boolean(banningUser && busyUserId === banningUser.id)}
          />
        </div>
      </ConfirmModal>

      <ConfirmModal
        isOpen={Boolean(confirmRevokeUser)}
        onClose={() => setConfirmRevokeUser(null)}
        onConfirm={async () => {
          if (!confirmRevokeUser) return;
          await handleRevokeUserSessions(confirmRevokeUser);
          setConfirmRevokeUser(null);
        }}
        title="Revoke User Sessions"
        variant="warning"
        confirmLabel="Revoke All Sessions"
        confirmingLabel="Revoking..."
        isConfirming={Boolean(confirmRevokeUser && busyUserId === confirmRevokeUser.id)}
        message={
          confirmRevokeUser
            ? `Sign ${confirmRevokeUser.name} (${confirmRevokeUser.email}) out of all active browsers and devices?`
            : ''
        }
      />

      <ConfirmModal
        isOpen={Boolean(confirmRevokeSession)}
        onClose={() => setConfirmRevokeSession(null)}
        onConfirm={async () => {
          if (!confirmRevokeSession) return;
          const isCurrent = Boolean(currentSessionId && confirmRevokeSession.id === currentSessionId);
          await handleRevokeSession(confirmRevokeSession.token, isCurrent);
          setConfirmRevokeSession(null);
        }}
        title={
          confirmRevokeSession && currentSessionId && confirmRevokeSession.id === currentSessionId
            ? 'Sign Out Current Session'
            : 'Revoke Device Session'
        }
        variant={
          confirmRevokeSession && currentSessionId && confirmRevokeSession.id === currentSessionId
            ? 'danger'
            : 'warning'
        }
        confirmLabel={
          confirmRevokeSession && currentSessionId && confirmRevokeSession.id === currentSessionId
            ? 'Sign Out'
            : 'Revoke Session'
        }
        confirmingLabel="Revoking..."
        isConfirming={Boolean(confirmRevokeSession && revokingToken === confirmRevokeSession.token)}
        message={
          confirmRevokeSession && currentSessionId && confirmRevokeSession.id === currentSessionId
            ? 'Sign out from your current device session?'
            : 'Immediately sign out this browser or device?'
        }
        details={
          confirmRevokeSession ? (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-theme-main">
                {parseUserAgent(confirmRevokeSession.userAgent)}
              </span>
              <span className="text-theme-sub">
                {confirmRevokeSession.ipAddress || 'IP unavailable'}
              </span>
            </div>
          ) : undefined
        }
      />

      <ConfirmModal
        isOpen={isConfirmingRevokeOthers}
        onClose={() => setIsConfirmingRevokeOthers(false)}
        onConfirm={async () => {
          await handleRevokeOtherSessions();
          setIsConfirmingRevokeOthers(false);
        }}
        title="Sign Out Other Devices"
        variant="warning"
        confirmLabel="Sign Out Others"
        confirmingLabel="Signing out..."
        isConfirming={isRevokingAllOthers}
        message="Revoke all other active sessions while keeping this current device signed in?"
      />

      <ConfirmModal
        isOpen={isConfirmingDeleteAccount}
        onClose={() => setIsConfirmingDeleteAccount(false)}
        onConfirm={executeDeleteAccount}
        title="Permanently Delete Account"
        subtitle="This action cannot be undone"
        variant="danger"
        confirmLabel="Delete Permanently"
        confirmingLabel="Deleting..."
        isConfirming={isDeletingAccount}
        message="Confirm permanent deletion of your profile, active sessions, saved preferences, and personal bet slips."
        details={
          <div className="flex flex-col gap-0.5">
            <span className="font-semibold text-theme-main">{user.name}</span>
            <span className="text-theme-sub">{user.email}</span>
          </div>
        }
      />
    </Modal>
  );
};
