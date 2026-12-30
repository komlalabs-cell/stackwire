'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Download,
  KeyRound,
  Mail,
  MessageSquare,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  ShieldAlert,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { apiFetch } from '@/lib/api';

type AuthSubTab =
  | 'users'
  | 'providers'
  | 'email_templates'
  | 'sms_templates'
  | 'otp'
  | 'sessions'
  | 'mfa'
  | 'security'
  | 'logs'
  | 'redirects';

export interface AuthConsoleUser {
  id: string;
  email: string;
  phone?: string;
  role: string;
  emailVerified?: boolean;
  phoneVerified?: boolean;
  isDisabled?: boolean;
  lastLoginAt?: string | null;
  provider?: string;
  mfaEnabled?: boolean;
  createdAt?: string;
  created_at?: string;
}

interface AuthSettingsData {
  otpLength: number;
  otpExpirySeconds: number;
  otpResendCooldownSeconds: number;
  otpMaxAttempts: number;
  otpDailyLimit: number;
  emailProvider: 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'smtp';
  smsProvider: 'twilio' | 'msg91' | 'whatsapp' | 'sns';
  dltSenderId: string;
  dltTemplateId: string;
  emailTemplateSubject: string;
  emailTemplateBody: string;
  smsTemplateBody: string;
  siteUrl: string;
  redirectUrls: string[];
  providersEnabled: Record<string, boolean>;
  providerHealth?: {
    emailConfigured: boolean;
    smsConfigured: boolean;
  };
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  email?: string;
  user_agent?: string;
  ip_address?: string;
  expires_at: string;
  revoked_at?: string | null;
  last_seen_at?: string;
  created_at: string;
}

interface AuthLogRow {
  id: string;
  user_id?: string | null;
  event_type: string;
  recipient?: string;
  ip_address?: string;
  status: string;
  detail?: string;
  created_at: string;
}

const DEFAULT_SETTINGS: AuthSettingsData = {
  otpLength: 6,
  otpExpirySeconds: 300,
  otpResendCooldownSeconds: 60,
  otpMaxAttempts: 5,
  otpDailyLimit: 500,
  emailProvider: 'resend',
  smsProvider: 'twilio',
  dltSenderId: '',
  dltTemplateId: '',
  emailTemplateSubject: 'Your verification code',
  emailTemplateBody: 'Your verification code is {{code}}. It expires in {{minutes}} minutes.',
  smsTemplateBody: 'Your verification code is {{code}}. Valid for {{minutes}} minutes.',
  siteUrl: '',
  redirectUrls: [],
  providersEnabled: {
    email: true,
    email_otp: true,
    sms_otp: false,
    google: false,
    github: false,
    apple: false,
    microsoft: false,
    anonymous: false,
  },
};

const SUB_TABS: Array<{ id: AuthSubTab; label: string }> = [
  { id: 'users', label: 'Users' },
  { id: 'providers', label: 'Providers' },
  { id: 'email_templates', label: 'Email Templates' },
  { id: 'sms_templates', label: 'SMS Templates' },
  { id: 'otp', label: 'OTP Settings' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'mfa', label: 'MFA' },
  { id: 'security', label: 'Security' },
  { id: 'logs', label: 'Auth Logs' },
  { id: 'redirects', label: 'Redirect URLs' },
];

const PROVIDER_LIST: Array<{ key: string; label: string; note: string }> = [
  { key: 'email', label: 'Email & Password', note: 'Scrypt-hashed passwords with JWT sessions' },
  { key: 'email_otp', label: 'Email OTP / Magic Code', note: 'Single-use HMAC-hashed verification codes' },
  { key: 'sms_otp', label: 'Phone OTP', note: 'SMS via MSG91 or Twilio, or approved Twilio WhatsApp OTP' },
  { key: 'google', label: 'Google OAuth', note: 'Configure GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET on API' },
  { key: 'github', label: 'GitHub OAuth', note: 'Provider toggle stored; OAuth callback wiring pending' },
  { key: 'apple', label: 'Apple Sign In', note: 'Provider toggle stored; OAuth callback wiring pending' },
  { key: 'microsoft', label: 'Microsoft OAuth', note: 'Provider toggle stored; OAuth callback wiring pending' },
  { key: 'anonymous', label: 'Anonymous Auth', note: 'Project toggle stored; guest token flow planned' },
];

export default function AuthConsole({
  anonKey,
  serviceKey,
  onReloadUsers: reloadWorkspace,
  flashStatus,
  themeClasses: t,
}: {
  anonKey: string;
  serviceKey: string;
  onReloadUsers: () => Promise<void>;
  flashStatus: (msg: string) => void;
  themeClasses: Record<string, string>;
}) {
  const [subTab, setSubTab] = useState<AuthSubTab>('users');
  const [settings, setSettings] = useState<AuthSettingsData>(DEFAULT_SETTINGS);
  const [sessions, setSessions] = useState<AuthSessionRow[]>([]);
  const [logs, setLogs] = useState<AuthLogRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  // Users controls
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('authenticated');
  const [userSearch, setUserSearch] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState<'all' | 'active' | 'disabled' | 'mfa'>('all');

  // Logs filter
  const [logFilter, setLogFilter] = useState('');

  // Redirect URL input
  const [newRedirectUrl, setNewRedirectUrl] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const [sRes, sessRes, logRes] = await Promise.all([
        apiFetch<{ settings: AuthSettingsData }>('/v1/auth/settings', { apiKey: serviceKey }),
        apiFetch<{ sessions: AuthSessionRow[] }>('/v1/auth/sessions', { apiKey: serviceKey }),
        apiFetch<{ logs: AuthLogRow[] }>('/v1/auth/logs', { apiKey: serviceKey }),
      ]);
      if (sRes.settings) setSettings({ ...DEFAULT_SETTINGS, ...sRes.settings });
      setSessions(sessRes.sessions ?? []);
      setLogs(logRes.logs ?? []);
    } catch (err: any) {
      setErrorMsg(err?.message ?? 'Failed to load authentication settings');
    } finally {
      setLoading(false);
    }
  }, [serviceKey]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function saveSettings(patch?: Partial<AuthSettingsData>) {
    setSaving(true);
    setErrorMsg('');
    const next = { ...settings, ...(patch ?? {}) };
    try {
      const res = await apiFetch<{ settings: AuthSettingsData }>('/v1/auth/settings', {
        method: 'PUT',
        apiKey: serviceKey,
        body: JSON.stringify({
          otpLength: Number(next.otpLength),
          otpExpirySeconds: Number(next.otpExpirySeconds),
          otpResendCooldownSeconds: Number(next.otpResendCooldownSeconds),
          otpMaxAttempts: Number(next.otpMaxAttempts),
          otpDailyLimit: Number(next.otpDailyLimit),
          emailProvider: next.emailProvider,
          smsProvider: next.smsProvider,
          dltSenderId: next.dltSenderId,
          dltTemplateId: next.dltTemplateId,
          emailTemplateSubject: next.emailTemplateSubject,
          emailTemplateBody: next.emailTemplateBody,
          smsTemplateBody: next.smsTemplateBody,
          siteUrl: next.siteUrl,
          redirectUrls: next.redirectUrls,
          providersEnabled: next.providersEnabled,
        }),
      });
      if (res.settings) setSettings({ ...DEFAULT_SETTINGS, ...res.settings });
      flashStatus('Authentication settings saved');
    } catch (err: any) {
      setErrorMsg(err?.message ?? 'Failed to save authentication settings');
    } finally {
      setSaving(false);
    }
  }

  type UserPage = {users:AuthConsoleUser[]; total:number; matched:number; disabled:number; mfa:number};
  const [page,setPage]=useState(1);
  const [revision,refresh]=useState(0);
  const [directory,setDirectory]=useState<UserPage|null>(null);
  const [directoryError,setDirectoryError]=useState(false);
  const [exporting,setExporting]=useState(false);
  const listUsers=useCallback((index:number,limit=100)=>{
    const query=new URLSearchParams({page:String(index),limit:String(limit),search:userSearch.trim(),status:userStatusFilter});
    return apiFetch<UserPage>('/v1/auth/users?'+query.toString(),{apiKey:serviceKey});
  },[serviceKey,userSearch,userStatusFilter]);
  useEffect(()=>{
    let active=true;
    setDirectory(null);
    setDirectoryError(false);
    const timer=setTimeout(()=>{
      listUsers(page).then(result=>{
        if(!active)return;
        if(!result.users.length && page>1){setPage(Math.max(1,Math.ceil(result.matched/100)));return;}
        setDirectory(result);
      }).catch(()=>{if(active)setDirectoryError(true)});
    },200);
    return ()=>{active=false; clearTimeout(timer)};
  },[page,listUsers,revision]);
  async function onReloadUsers(){
    refresh(x=>x+1);
    await reloadWorkspace();
  }
  const filteredUsers=directory?.users??[];
  const pageCount=Math.max(1,Math.ceil((directory?.matched??0)/100));

  const filteredLogs = useMemo(() => {
    const q = logFilter.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (l) =>
        l.event_type.toLowerCase().includes(q) ||
        (l.recipient ?? '').toLowerCase().includes(q) ||
        l.status.toLowerCase().includes(q)
    );
  }, [logs, logFilter]);

  async function exportUsersCsv() {
    if(exporting||!directory?.matched)return;
    setExporting(true);
    try {
    const all:AuthConsoleUser[]=[];
    for(let i=1;i<=Math.ceil(directory.matched/500);i++){
      const chunk=await listUsers(i,500);
      if(chunk.matched!==directory.matched)throw Error('Directory changed');
      all.push(...chunk.users);
    }
    if(new Set(all.map(x=>x.id)).size!==directory.matched)throw Error('Directory changed');
    const header = 'id,email,phone,role,provider,email_verified,phone_verified,mfa_enabled,is_disabled,last_login_at,created_at';
    const lines = all.map((u) =>
      [
        u.id,
        u.email,
        u.phone ?? '',
        u.role,
        u.provider ?? 'email',
        Boolean(u.emailVerified),
        Boolean(u.phoneVerified),
        Boolean(u.mfaEnabled),
        Boolean(u.isDisabled),
        u.lastLoginAt ?? '',
        u.createdAt ?? u.created_at ?? '',
      ]
        .map((v) => `"${String(v).replace(/^(\s*[=+@-])/, "'$1").replace(/"/g, '""')}"`)
        .join(',')
    );
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'stackwire-users.csv';
    a.click();
    URL.revokeObjectURL(url);
    } catch { setErrorMsg('Could not export complete results. Refresh the directory and retry.'); }
    finally { setExporting(false); }
  }

  const activeSessions = sessions.filter((s) => !s.revoked_at);

  return (
    <div className="p-6 space-y-4">
      {/* Sub-navigation bar */}
      <div className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-2 ${t.card}`}>
        <div className="flex flex-wrap gap-1">
          {SUB_TABS.map((item) => (
            <button
              key={item.id}
              onClick={() => setSubTab(item.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                subTab === item.id ? t.navActive : `${t.muted} ${t.rowHover}`
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <button
          onClick={() => {
            onReloadUsers();
            loadAll();
          }}
          disabled={loading}
          className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs ${t.border} ${t.rowHover}`}
        >
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {errorMsg && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* 1. USERS */}
      {subTab === 'users' && (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-2">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErrorMsg('');
                try {
                  await apiFetch('/v1/auth/signup', {
                    method: 'POST',
                    apiKey: anonKey,
                    body: JSON.stringify({ email: newUserEmail, password: newUserPassword }),
                  });
                  setNewUserEmail('');
                  setNewUserPassword('');
                  await onReloadUsers();
                  await loadAll();
                  flashStatus('Added project user');
                } catch (err: any) {
                  setErrorMsg(err?.message ?? 'Failed to add user');
                }
              }}
              className={`flex flex-wrap items-center gap-2 rounded-xl border p-4 ${t.card}`}
            >
              <div className={`w-full text-[11px] font-bold uppercase ${t.muted}`}>Create User</div>
              <input
                type="email"
                required
                placeholder="student@example.com"
                value={newUserEmail}
                onChange={(e) => setNewUserEmail(e.target.value)}
                className={`flex-1 min-w-[170px] rounded-lg border px-3 py-1.5 text-xs ${t.input}`}
              />
              <input
                type="password"
                required
                minLength={6}
                placeholder="Password (min 6)"
                value={newUserPassword}
                onChange={(e) => setNewUserPassword(e.target.value)}
                className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${t.input}`}
              />
              <button className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950">
                <Plus className="h-3.5 w-3.5" />
                Add
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErrorMsg('');
                try {
                  const res = await apiFetch<{ deliveryStatus?: string }>('/v1/auth/invite', {
                    method: 'POST',
                    apiKey: serviceKey,
                    body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
                  });
                  setInviteEmail('');
                  await onReloadUsers();
                  await loadAll();
                  flashStatus(
                    res.deliveryStatus === 'configuration_required'
                      ? 'User invited (email provider configuration required)'
                      : `Invited user (${res.deliveryStatus ?? 'created'})`
                  );
                } catch (err: any) {
                  setErrorMsg(err?.message ?? 'Failed to invite user');
                }
              }}
              className={`flex flex-wrap items-center gap-2 rounded-xl border p-4 ${t.card}`}
            >
              <div className={`w-full text-[11px] font-bold uppercase ${t.muted}`}>Invite User</div>
              <input
                type="email"
                required
                placeholder="invite@example.com"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                className={`flex-1 min-w-[170px] rounded-lg border px-3 py-1.5 text-xs ${t.input}`}
              />
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value)}
                className={`rounded-lg border px-2 py-1.5 text-xs ${t.input}`}
              >
                <option value="authenticated">authenticated</option>
                <option value="admin">admin</option>
                <option value="teacher">teacher</option>
                <option value="student">student</option>
                <option value="staff">staff</option>
              </select>
              <button className="flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-400">
                <Mail className="h-3.5 w-3.5" />
                Invite
              </button>
            </form>
          </div>

          <div className={`rounded-xl border p-5 ${t.card}`}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className={`text-sm font-bold ${t.heading}`}>
                Project Users {directory ? '('+directory.matched+' of '+directory.total+')' : ''}
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" disabled={!directory||page<=1} className="text-xs disabled:opacity-40" onClick={()=>setPage(page-1)}>Previous</button>
                <span className="text-xs">Page {page} / {directory?pageCount:'…'}</span>
                <button type="button" disabled={!directory||page>=pageCount} className="text-xs disabled:opacity-40" onClick={()=>setPage(page+1)}>Next</button>
                <div className="relative">
                  <Search className={`pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 ${t.muted}`} />
                  <input
                    placeholder="Search email, phone, role"
                    value={userSearch}
                    onChange={(e) => {setPage(1); setUserSearch(e.target.value)}}
                    className={`rounded-lg border py-1.5 pl-8 pr-3 text-xs ${t.input}`}
                  />
                </div>
                <select
                  value={userStatusFilter}
                  onChange={(e) => {setPage(1); setUserStatusFilter(e.target.value as any)}}
                  className={`rounded-lg border px-2 py-1.5 text-xs ${t.input}`}
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active</option>
                  <option value="disabled">Disabled</option>
                  <option value="mfa">MFA enabled</option>
                </select>
                <button
                  onClick={exportUsersCsv} disabled={!directory?.matched||exporting}
                  className={`flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs ${t.border} ${t.rowHover}`}
                >
                  <Download className="h-3 w-3" />
                  {exporting?'Exporting…':'Export matches'}
                </button>
              </div>
            </div>

            <div className={`overflow-x-auto rounded-lg border ${t.border}`}>
              <table className="w-full text-left text-xs">
                <thead className={`border-b ${t.subcard} ${t.border}`}>
                  <tr>
                    <th className={`px-3 py-2 ${t.muted}`}>Email / Phone</th>
                    <th className={`px-3 py-2 ${t.muted}`}>Role</th>
                    <th className={`px-3 py-2 ${t.muted}`}>Provider</th>
                    <th className={`px-3 py-2 ${t.muted}`}>Status</th>
                    <th className={`px-3 py-2 ${t.muted}`}>Last Login</th>
                    <th className={`px-3 py-2 text-right ${t.muted}`}>Actions</th>
                  </tr>
                </thead>
                <tbody className={`divide-y ${t.border}`}>
                  {filteredUsers.map((u) => (
                    <tr key={u.id} className={t.rowHover}>
                      <td className="px-3 py-2">
                        <div className="font-medium">{u.email}</div>
                        {u.phone && <div className={`font-mono text-[10px] ${t.muted}`}>{u.phone}</div>}
                      </td>
                      <td className="px-3 py-2">
                        <select
                          value={u.role}
                          onChange={async (e) => {
                            await apiFetch(`/v1/auth/users/${u.id}`, {
                              method: 'PATCH',
                              apiKey: serviceKey,
                              body: JSON.stringify({ role: e.target.value }),
                            });
                            await onReloadUsers();
                            flashStatus(`Updated role for ${u.email}`);
                          }}
                          className={`rounded border px-2 py-0.5 text-[11px] ${t.input}`}
                        >
                          <option value="authenticated">authenticated</option>
                          <option value="admin">admin</option>
                          <option value="teacher">teacher</option>
                          <option value="student">student</option>
                          <option value="staff">staff</option>
                        </select>
                      </td>
                      <td className={`px-3 py-2 font-mono text-[11px] ${t.muted}`}>{u.provider ?? 'email'}</td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1">
                          {u.isDisabled ? (
                            <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-400">
                              disabled
                            </span>
                          ) : (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">
                              active
                            </span>
                          )}
                          {u.emailVerified && (
                            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-400">
                              email verified
                            </span>
                          )}
                          {u.mfaEnabled && (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-400">
                              MFA
                            </span>
                          )}
                        </div>
                      </td>
                      <td className={`px-3 py-2 text-[11px] ${t.muted}`}>
                        {u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'Never'}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            title={u.isDisabled ? 'Enable user' : 'Disable user'}
                            onClick={async () => {
                              await apiFetch(`/v1/auth/users/${u.id}/status`, {
                                method: 'PATCH',
                                apiKey: serviceKey,
                                body: JSON.stringify({ isDisabled: !u.isDisabled }),
                              });
                              await onReloadUsers();
                              await loadAll();
                              flashStatus(`${u.isDisabled ? 'Enabled' : 'Disabled'} ${u.email}`);
                            }}
                            className={`hover:text-amber-400 ${t.muted}`}
                          >
                            {u.isDisabled ? <UserCheck className="h-3.5 w-3.5" /> : <Ban className="h-3.5 w-3.5" />}
                          </button>
                          <button
                            title="Revoke all sessions"
                            onClick={async () => {
                              await apiFetch('/v1/auth/sessions/revoke-all', {
                                method: 'POST',
                                apiKey: serviceKey,
                                body: JSON.stringify({ userId: u.id }),
                              });
                              await loadAll();
                              flashStatus(`Revoked all sessions for ${u.email}`);
                            }}
                            className={`hover:text-sky-400 ${t.muted}`}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                          </button>
                          <button
                            title="Delete user"
                            onClick={async () => {
                              if (!window.confirm(`Delete user "${u.email}"?`)) return;
                              await apiFetch(`/v1/auth/users/${u.id}`, {
                                method: 'DELETE',
                                apiKey: serviceKey,
                              });
                              await onReloadUsers();
                              await loadAll();
                              flashStatus(`Deleted user "${u.email}"`);
                            }}
                            className={`hover:text-rose-400 ${t.muted}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {filteredUsers.length === 0 && (
                    <tr>
                      <td colSpan={6} className={`px-3 py-6 text-center ${t.muted}`}>
                        {directoryError?'Unable to load users. Refresh to retry.':directory?'No matching users in this project.':'Loading users…'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* 2. PROVIDERS */}
      {subTab === 'providers' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className={`text-sm font-bold ${t.heading}`}>Authentication Providers</h3>
              <p className={`text-xs ${t.muted}`}>
                Secrets are managed strictly via server environment variables and never exposed here.
              </p>
            </div>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving...' : 'Save Providers'}
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            {PROVIDER_LIST.map((p) => {
              const enabled = Boolean(settings.providersEnabled?.[p.key]);
              return (
                <div key={p.key} className={`flex items-start justify-between gap-3 rounded-lg border p-3.5 ${t.subcard} ${t.border}`}>
                  <div>
                    <div className="text-xs font-semibold">{p.label}</div>
                    <div className={`mt-0.5 text-[11px] ${t.muted}`}>{p.note}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        providersEnabled: { ...prev.providersEnabled, [p.key]: e.target.checked },
                      }))
                    }
                    className="mt-1 h-4 w-4 accent-emerald-500"
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 3. EMAIL TEMPLATES */}
      {subTab === 'email_templates' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex items-center justify-between">
            <h3 className={`text-sm font-bold ${t.heading}`}>Email OTP Template</h3>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              Save Template
            </button>
          </div>
          <label className="block space-y-1">
            <span className={`text-[11px] font-semibold ${t.muted}`}>Subject</span>
            <input
              value={settings.emailTemplateSubject}
              onChange={(e) => setSettings((s) => ({ ...s, emailTemplateSubject: e.target.value }))}
              className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
            />
          </label>
          <label className="block space-y-1">
            <span className={`text-[11px] font-semibold ${t.muted}`}>
              Body (placeholders: {'{{code}}'}, {'{{minutes}}'})
            </span>
            <textarea
              rows={5}
              value={settings.emailTemplateBody}
              onChange={(e) => setSettings((s) => ({ ...s, emailTemplateBody: e.target.value }))}
              className={`w-full rounded-lg border px-3 py-2 font-mono text-xs ${t.input}`}
            />
          </label>
        </div>
      )}

      {/* 4. SMS TEMPLATES */}
      {subTab === 'sms_templates' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex items-center justify-between">
            <h3 className={`flex items-center gap-1.5 text-sm font-bold ${t.heading}`}>
              <MessageSquare className="h-4 w-4 text-emerald-400" />
              SMS Template & India DLT Configuration
            </h3>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              Save SMS Template
            </button>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="block space-y-1">
              <span className={`text-[11px] font-semibold ${t.muted}`}>India DLT Sender ID</span>
              <input
                placeholder="e.g. STKWRE"
                value={settings.dltSenderId}
                onChange={(e) => setSettings((s) => ({ ...s, dltSenderId: e.target.value }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
            <label className="block space-y-1">
              <span className={`text-[11px] font-semibold ${t.muted}`}>DLT Approved Template ID</span>
              <input
                placeholder="120716..."
                value={settings.dltTemplateId}
                onChange={(e) => setSettings((s) => ({ ...s, dltTemplateId: e.target.value }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className={`text-[11px] font-semibold ${t.muted}`}>
              SMS Body (placeholders: {'{{code}}'}, {'{{minutes}}'})
            </span>
            <textarea
              rows={4}
              value={settings.smsTemplateBody}
              onChange={(e) => setSettings((s) => ({ ...s, smsTemplateBody: e.target.value }))}
              className={`w-full rounded-lg border px-3 py-2 font-mono text-xs ${t.input}`}
            />
          </label>
        </div>
      )}

      {/* 5. OTP SETTINGS */}
      {subTab === 'otp' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className={`text-sm font-bold ${t.heading}`}>OTP Policy & Provider Health</h3>
              <div className="mt-1 flex flex-wrap gap-2 text-[11px]">
                <span
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
                    settings.providerHealth?.emailConfigured
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-amber-500/15 text-amber-400'
                  }`}
                >
                  {settings.providerHealth?.emailConfigured ? (
                    <CheckCircle2 className="h-3 w-3" />
                  ) : (
                    <ShieldAlert className="h-3 w-3" />
                  )}
                  Email: {settings.providerHealth?.emailConfigured ? 'Configured' : 'Provider configuration required'}
                </span>
                <span
                  className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
                    settings.providerHealth?.smsConfigured
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-amber-500/15 text-amber-400'
                  }`}
                >
                  {settings.providerHealth?.smsConfigured ? (
                    <CheckCircle2 className="h-3 w-3" />
                  ) : (
                    <ShieldAlert className="h-3 w-3" />
                  )}
                  Phone OTP: {settings.providerHealth?.smsConfigured ? 'Configured' : 'Provider configuration required'}
                </span>
              </div>
            </div>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              Save OTP Settings
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Email Provider</span>
              <select
                value={settings.emailProvider}
                onChange={(e) => setSettings((s) => ({ ...s, emailProvider: e.target.value as any }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              >
                <option value="resend">Resend</option>
                <option value="sendgrid">SendGrid</option>
                <option value="mailgun">Mailgun</option>
                <option value="ses">Amazon SES</option>
                <option value="smtp">Custom SMTP</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Phone OTP provider</span>
              <select
                value={settings.smsProvider}
                onChange={(e) => setSettings((s) => ({ ...s, smsProvider: e.target.value as any }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              >
                <option value="twilio">Twilio</option>
                <option value="msg91">MSG91 (India DLT)</option>
                <option value="whatsapp">WhatsApp via Twilio</option>
                <option value="sns" disabled>Amazon SNS (unavailable)</option>
              </select>
              <small className="block">Use +country code and number. Enable Phone OTP and allow this project in PHONE_OTP_PROJECT_IDS on the API server.
                {settings.smsProvider === 'whatsapp' && ' Requires an approved WhatsApp authentication template, sender and recipient consent. SMS body is ignored.'}
                {settings.smsProvider === 'msg91' && ' Match the MSG91 flow variable to MSG91_OTP_VARIABLE (default OTP).'}
              </small>
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>OTP Length (4–8)</span>
              <input
                type="number"
                min={4}
                max={8}
                value={settings.otpLength}
                onChange={(e) => setSettings((s) => ({ ...s, otpLength: Number(e.target.value) }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Expiry (seconds)</span>
              <input
                type="number"
                min={60}
                max={1800}
                value={settings.otpExpirySeconds}
                onChange={(e) => setSettings((s) => ({ ...s, otpExpirySeconds: Number(e.target.value) }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Resend Cooldown (seconds)</span>
              <input
                type="number"
                min={15}
                max={600}
                value={settings.otpResendCooldownSeconds}
                onChange={(e) => setSettings((s) => ({ ...s, otpResendCooldownSeconds: Number(e.target.value) }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Max Attempts per Challenge</span>
              <input
                type="number"
                min={3}
                max={10}
                value={settings.otpMaxAttempts}
                onChange={(e) => setSettings((s) => ({ ...s, otpMaxAttempts: Number(e.target.value) }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-[11px] ${t.muted}`}>Daily Project OTP Limit</span>
              <input
                type="number"
                min={10}
                max={100000}
                value={settings.otpDailyLimit}
                onChange={(e) => setSettings((s) => ({ ...s, otpDailyLimit: Number(e.target.value) }))}
                className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
              />
              <small className="block">Includes failed attempts and retries over 24 hours. For 1,000 students with one resend each, budget at least 2,000. Shared networks also need a rate-limit plan.</small>
            </label>
          </div>
        </div>
      )}

      {/* 6. SESSIONS */}
      {subTab === 'sessions' && (
        <div className={`rounded-xl border p-5 space-y-3 ${t.card}`}>
          <h3 className={`text-sm font-bold ${t.heading}`}>
            Sessions ({activeSessions.length} active / {sessions.length} total)
          </h3>
          <div className={`overflow-x-auto rounded-lg border ${t.border}`}>
            <table className="w-full text-left text-xs">
              <thead className={`border-b ${t.subcard} ${t.border}`}>
                <tr>
                  <th className={`px-3 py-2 ${t.muted}`}>User</th>
                  <th className={`px-3 py-2 ${t.muted}`}>IP</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Created</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Status</th>
                  <th className={`px-3 py-2 text-right ${t.muted}`}>Action</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${t.border}`}>
                {sessions.map((s) => (
                  <tr key={s.id} className={t.rowHover}>
                    <td className="px-3 py-2">{s.email ?? s.user_id.slice(0, 8)}</td>
                    <td className={`px-3 py-2 font-mono text-[11px] ${t.muted}`}>{s.ip_address || '-'}</td>
                    <td className={`px-3 py-2 text-[11px] ${t.muted}`}>{new Date(s.created_at).toLocaleString()}</td>
                    <td className="px-3 py-2">
                      {s.revoked_at ? (
                        <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-400">revoked</span>
                      ) : (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-400">active</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {!s.revoked_at && (
                        <button
                          onClick={async () => {
                            await apiFetch(`/v1/auth/sessions/${s.id}`, {
                              method: 'DELETE',
                              apiKey: serviceKey,
                            });
                            await loadAll();
                            flashStatus('Session revoked');
                          }}
                          className="text-[11px] text-rose-400 hover:underline"
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {sessions.length === 0 && (
                  <tr>
                    <td colSpan={5} className={`px-3 py-6 text-center ${t.muted}`}>
                      No tracked sessions yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 7. MFA */}
      {subTab === 'mfa' && (
        <div className={`rounded-xl border p-5 space-y-3 ${t.card}`}>
          <h3 className={`flex items-center gap-1.5 text-sm font-bold ${t.heading}`}>
            <Shield className="h-4 w-4 text-emerald-400" />
            Multi-Factor Authentication (TOTP)
          </h3>
          <p className={`text-xs ${t.muted}`}>
            Application users enroll authenticator apps via <code>POST /v1/auth/mfa/totp/enroll</code> and verify with{' '}
            <code>POST /v1/auth/mfa/totp/verify</code>. Recovery codes are hashed at rest; TOTP secrets are never shown here.
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={`text-[11px] ${t.muted}`}>MFA Enrolled Users</div>
              <div className="mt-1 text-2xl font-bold">{directory?.mfa??'—'}</div>
            </div>
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={`text-[11px] ${t.muted}`}>Total Users</div>
              <div className="mt-1 text-2xl font-bold">{directory?.total??'—'}</div>
            </div>
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={`text-[11px] ${t.muted}`}>Protocol</div>
              <div className="mt-1 text-sm font-semibold">RFC 6238 (6-digit, 30s)</div>
            </div>
          </div>
        </div>
      )}

      {/* 8. SECURITY */}
      {subTab === 'security' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex items-center justify-between">
            <h3 className={`text-sm font-bold ${t.heading}`}>Security Summary & Site URL</h3>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              Save
            </button>
          </div>
          <label className="block space-y-1">
            <span className={`text-[11px] ${t.muted}`}>Primary Site URL</span>
            <input
              placeholder="https://yourapp.com"
              value={settings.siteUrl}
              onChange={(e) => setSettings((s) => ({ ...s, siteUrl: e.target.value }))}
              className={`w-full rounded-lg border px-3 py-2 text-xs ${t.input}`}
            />
          </label>
          <div className="grid gap-3 md:grid-cols-3 text-xs">
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={t.muted}>Disabled Accounts</div>
              <div className="mt-1 text-xl font-bold">{directory?.disabled??'—'}</div>
            </div>
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={t.muted}>OTP Lockout Threshold</div>
              <div className="mt-1 text-xl font-bold">{settings.otpMaxAttempts} attempts</div>
            </div>
            <div className={`rounded-lg border p-3 ${t.subcard} ${t.border}`}>
              <div className={t.muted}>Password Hashing</div>
              <div className="mt-1 font-mono text-xs">scrypt (per-user salt)</div>
            </div>
          </div>
        </div>
      )}

      {/* 9. AUTH LOGS */}
      {subTab === 'logs' && (
        <div className={`rounded-xl border p-5 space-y-3 ${t.card}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className={`text-sm font-bold ${t.heading}`}>Auth Audit Logs ({filteredLogs.length})</h3>
            <input
              placeholder="Filter by event, recipient, status"
              value={logFilter}
              onChange={(e) => setLogFilter(e.target.value)}
              className={`rounded-lg border px-3 py-1.5 text-xs ${t.input}`}
            />
          </div>
          <div className={`overflow-x-auto rounded-lg border ${t.border}`}>
            <table className="w-full text-left text-xs">
              <thead className={`border-b ${t.subcard} ${t.border}`}>
                <tr>
                  <th className={`px-3 py-2 ${t.muted}`}>Time</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Event</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Recipient</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Status</th>
                  <th className={`px-3 py-2 ${t.muted}`}>Detail</th>
                </tr>
              </thead>
              <tbody className={`divide-y ${t.border}`}>
                {filteredLogs.map((l) => (
                  <tr key={l.id} className={t.rowHover}>
                    <td className={`px-3 py-2 text-[11px] ${t.muted}`}>{new Date(l.created_at).toLocaleString()}</td>
                    <td className="px-3 py-2 font-mono text-[11px]">{l.event_type}</td>
                    <td className={`px-3 py-2 text-[11px] ${t.muted}`}>{l.recipient || '-'}</td>
                    <td className="px-3 py-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          l.status === 'ok' || l.status === 'sent'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : l.status === 'configuration_required' || l.status === 'dev_inbox'
                              ? 'bg-amber-500/15 text-amber-400'
                              : 'bg-rose-500/15 text-rose-400'
                        }`}
                      >
                        {l.status}
                      </span>
                    </td>
                    <td className={`px-3 py-2 text-[11px] ${t.muted}`}>{l.detail || '-'}</td>
                  </tr>
                ))}
                {filteredLogs.length === 0 && (
                  <tr>
                    <td colSpan={5} className={`px-3 py-6 text-center ${t.muted}`}>
                      No authentication events recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 10. REDIRECT URLS */}
      {subTab === 'redirects' && (
        <div className={`rounded-xl border p-5 space-y-4 ${t.card}`}>
          <div className="flex items-center justify-between">
            <h3 className={`text-sm font-bold ${t.heading}`}>Allowed Redirect URLs</h3>
            <button
              onClick={() => saveSettings()}
              disabled={saving}
              className="flex items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-zinc-950"
            >
              <Save className="h-3.5 w-3.5" />
              Save URLs
            </button>
          </div>
          <div className="flex gap-2">
            <input
              placeholder="https://yourapp.com/auth/callback"
              value={newRedirectUrl}
              onChange={(e) => setNewRedirectUrl(e.target.value)}
              className={`flex-1 rounded-lg border px-3 py-1.5 text-xs ${t.input}`}
            />
            <button
              onClick={() => {
                const url = newRedirectUrl.trim();
                if (!url) return;
                if (!settings.redirectUrls.includes(url)) {
                  setSettings((s) => ({ ...s, redirectUrls: [...s.redirectUrls, url] }));
                }
                setNewRedirectUrl('');
              }}
              className="flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-400"
            >
              <Plus className="h-3.5 w-3.5" />
              Add URL
            </button>
          </div>
          <div className="space-y-1.5">
            {settings.redirectUrls.map((url) => (
              <div
                key={url}
                className={`flex items-center justify-between rounded-lg border px-3 py-2 font-mono text-xs ${t.subcard} ${t.border}`}
              >
                <span>{url}</span>
                <button
                  onClick={() =>
                    setSettings((s) => ({ ...s, redirectUrls: s.redirectUrls.filter((u) => u !== url) }))
                  }
                  className={`hover:text-rose-400 ${t.muted}`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {settings.redirectUrls.length === 0 && (
              <div className={`text-xs ${t.muted}`}>No redirect URLs configured yet.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
