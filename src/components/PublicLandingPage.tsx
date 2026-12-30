import React, { useState, useEffect, useRef } from 'react';
import {
  CheckCircle2,
  XCircle,
  Eye,
  EyeOff,
  Lock,
  Mail,
  Moon,
  Sun,
  User as UserIcon,
  ShieldCheck,
  TrendingUp,
  ArrowRight,
  AlertCircle,
} from 'lucide-react';
import { AppLogo, Button, Card, Input, SegmentedTabs, StatTile } from './ui/index.js';
import { PublicPerformanceSummary } from '../core/types.js';
import { EngineService } from '../services/engineService.js';
import { authClient, setInMemoryAuthToken } from '../lib/authClient.js';

interface PublicLandingPageProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onAuthenticated: () => void | Promise<void>;
  onShowToast?: (message: string, type?: 'success' | 'info' | 'danger') => void;
}

type AuthMode = 'SIGN_IN' | 'SIGN_UP';

function formatPct(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '0.0%';
  return `${value.toFixed(1)}%`;
}

function formatVerdictDate(dateStr: string): string {
  if (!dateStr) return '—';
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return dateStr.slice(0, 10);
  return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export const PublicLandingPage: React.FC<PublicLandingPageProps> = ({
  theme,
  onToggleTheme,
  onAuthenticated,
  onShowToast,
}) => {
  const [summary, setSummary] = useState<PublicPerformanceSummary | null>(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState<boolean>(true);
  const [needsAdminBootstrap, setNeedsAdminBootstrap] = useState<boolean>(false);

  const [authMode, setAuthMode] = useState<AuthMode>('SIGN_IN');
  const [name, setName] = useState<string>('');
  const [email, setEmail] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [verificationCode, setVerificationCode] = useState<string>('');
  const [verificationNotice, setVerificationNotice] = useState<string | null>(null);
  const [isSendingCode, setIsSendingCode] = useState<boolean>(false);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  const authPanelRef = useRef<HTMLDivElement | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) {
        clearTimeout(focusTimerRef.current);
        focusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setIsLoadingSummary(true);

    Promise.all([
      EngineService.getPublicPerformanceSummary(),
      EngineService.getAccountBootstrapStatus(),
    ])
      .then(([perfSummary, bootstrap]) => {
        if (cancelled) return;
        if (perfSummary) {
          setSummary(perfSummary);
        }
        setNeedsAdminBootstrap(Boolean(bootstrap?.needsAdminBootstrap));
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingSummary(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const handleFocusAuth = (mode: AuthMode = 'SIGN_IN') => {
    setAuthMode(mode);
    setAuthError(null);
    authPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    focusTimerRef.current = setTimeout(() => {
      document.getElementById('auth-email-input')?.focus();
      focusTimerRef.current = null;
    }, 150);
  };

  const handleSwitchMode = (nextMode: AuthMode) => {
    setAuthMode(nextMode);
    setAuthError(null);
    setVerificationNotice(null);
    setPassword('');
    setConfirmPassword('');
    setVerificationCode('');
  };

  const handleRequestVerificationCode = async () => {
    setAuthError(null);
    setVerificationNotice(null);
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setAuthError('Enter a valid email address first.');
      return;
    }
    setIsSendingCode(true);
    try {
      const res = await EngineService.requestEmailVerificationCode(cleanEmail);
      if (res.success) {
        setVerificationNotice(res.message || 'Verification code issued. Enter your 6-digit code below.');
        onShowToast?.('Verification code sent.', 'success');
      } else {
        setAuthError(res.error || 'Could not send verification code.');
      }
    } catch {
      setAuthError('Could not request verification code.');
    } finally {
      setIsSendingCode(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setAuthError('Enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setAuthError('Password must be at least 8 characters.');
      return;
    }

    const cleanCode = verificationCode.trim();
    if (authMode === 'SIGN_UP') {
      const cleanName = name.trim();
      if (cleanName.length < 2) {
        setAuthError('Enter your name (at least 2 characters).');
        return;
      }
      if (password !== confirmPassword) {
        setAuthError('Passwords do not match.');
        return;
      }
      if (!/^\d{6}$/.test(cleanCode)) {
        setAuthError('Enter the 6-digit email verification code.');
        return;
      }
    }

    setIsSubmitting(true);
    try {
      if (authMode === 'SIGN_IN') {
        const res = await authClient.signIn.email({
          email: cleanEmail,
          password,
        });
        if (res.error) {
          setAuthError(res.error.message || 'Invalid email or password.');
          return;
        }
        const token = (res.data as { token?: string } | null)?.token;
        if (token) {
          setInMemoryAuthToken(token);
        }
        onShowToast?.('Signed in successfully.', 'success');
        await onAuthenticated();
      } else {
        const verifyRes = await EngineService.verifyEmailCode(cleanEmail, cleanCode);
        if (!verifyRes.success || !verifyRes.verified) {
          setAuthError(verifyRes.error || 'Invalid email verification code.');
          return;
        }
        const res = await authClient.signUp.email({
          name: name.trim(),
          email: cleanEmail,
          password,
        });
        if (res.error) {
          setAuthError(res.error.message || 'Unable to create account.');
          return;
        }
        const token = (res.data as { token?: string } | null)?.token;
        if (token) {
          setInMemoryAuthToken(token);
        }
        onShowToast?.(
          needsAdminBootstrap
            ? 'Administrator account created and signed in.'
            : 'Account created and signed in.',
          'success'
        );
        await onAuthenticated();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Authentication request failed.';
      setAuthError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  const totalEvaluated = summary?.totalEvaluated ?? 0;
  const wonCount = summary?.wonCount ?? 0;
  const lostCount = summary?.lostCount ?? 0;
  const winPct = summary?.winPct ?? 0;
  const lossPct = summary?.lossPct ?? 0;
  const winWidthPct = totalEvaluated > 0 ? Math.max(2, Math.min(98, winPct)) : 50;
  const lossWidthPct = totalEvaluated > 0 ? Math.max(2, 100 - winWidthPct) : 50;

  return (
    <div className="min-h-screen bg-transparent text-theme-main flex flex-col font-sans">
      {/* Single-Row Top Bar */}
      <header className="sticky top-0 z-40 h-[3.25rem] bg-theme-glass border-b border-theme-subdued">
        <div className="w-full max-w-6xl h-full mx-auto px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <AppLogo size={28} mode={theme} title="Apex predictions" />
            <span className="font-bold text-base tracking-[-0.015em] text-theme-main whitespace-nowrap truncate">
              Apex predictions
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleTheme}
              className="w-[1.875rem] h-[1.875rem] rounded-xl hover:bg-theme-subtle flex items-center justify-center text-theme-sub hover:text-theme-main transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => handleFocusAuth('SIGN_IN')}
            >
              <span>Sign In</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>
      </header>

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-6">
        {/* Split Hero: Settled Accuracy Record (Left) + Inline Auth Form (Right) */}
        <section>
          <div className="min-w-0 flex flex-col gap-3.5">
            <h1 className="text-2xl sm:text-[1.75rem] font-bold tracking-[-0.025em] leading-[1.15] text-theme-main">
              Football predictions, modelled for today.
            </h1>
            <p className="text-sm sm:text-base text-theme-sub leading-relaxed max-w-2xl">
              ApexTips turns match data into one clear pick per fixture — with the
              probability behind it, so you can judge the tip before you take it.
            </p>
            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <Button
                variant="primary"
                size="lg"
                onClick={() => handleFocusAuth('SIGN_IN')}
              >
                <span>See today&apos;s tips</span>
                <ArrowRight className="w-4 h-4" />
              </Button>
              <p className="text-xs text-theme-dim">
                Tips are model outputs, not guarantees. 18+. Bet responsibly.
              </p>
            </div>

            <Card surface="elevated" padding="lg" radius="2xl" className="flex-1 flex flex-col justify-between gap-4">
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <TrendingUp className="w-4 h-4 text-theme-primary shrink-0" />
                    <span className="text-sm font-semibold text-theme-main">
                      Win / Loss Accuracy
                    </span>
                  </div>
                  <span className="text-xs text-theme-dim tabular-nums">
                    {isLoadingSummary
                      ? 'Loading...'
                      : `${totalEvaluated.toLocaleString()} settled`}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-4 items-end">
                  <div>
                    <div className="text-xs font-medium text-theme-sub">Win Rate</div>
                    <div className="text-[2rem] sm:text-[2.375rem] font-bold tabular-nums leading-none tracking-[-0.03em] text-theme-success mt-1">
                      {isLoadingSummary ? '—' : formatPct(winPct)}
                    </div>
                    <div className="text-xs text-theme-sub tabular-nums mt-1.5">
                      {wonCount.toLocaleString()} won
                    </div>
                  </div>

                  <div className="text-right">
                    <div className="text-xs font-medium text-theme-sub">Loss Rate</div>
                    <div className="text-[2rem] sm:text-[2.375rem] font-bold tabular-nums leading-none tracking-[-0.03em] text-theme-danger mt-1">
                      {isLoadingSummary ? '—' : formatPct(lossPct)}
                    </div>
                    <div className="text-xs text-theme-sub tabular-nums mt-1.5">
                      {lostCount.toLocaleString()} lost
                    </div>
                  </div>
                </div>

                <div
                  className="h-1.5 w-full rounded-full overflow-hidden bg-theme-subtle flex"
                  role="img"
                  aria-label={`Win rate ${formatPct(winPct)}, Loss rate ${formatPct(lossPct)}`}
                >
                  <div
                    className="h-full bg-theme-success transition-[width] duration-200"
                    style={{ width: `${winWidthPct}%` }}
                  />
                  <div
                    className="h-full bg-theme-danger transition-[width] duration-200"
                    style={{ width: `${lossWidthPct}%` }}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
                <StatTile
                  label="1X2 Hit Rate"
                  value={isLoadingSummary ? '—' : formatPct(summary?.oneX2AccuracyPct)}
                  subValue={`${(summary?.oneX2Evaluated ?? 0).toLocaleString()} matches`}
                  tone="accent"
                  surface="card"
                />
                <StatTile
                  label="Featured Tips"
                  value={
                    isLoadingSummary
                      ? '—'
                      : summary?.featuredTips.settledLegs
                      ? formatPct(summary.featuredTips.hitRatePct)
                      : '—'
                  }
                  subValue={
                    summary?.featuredTips.settledLegs
                      ? `${summary.featuredTips.wonLegs}/${summary.featuredTips.settledLegs} legs`
                      : 'Pending'
                  }
                  tone="info"
                  surface="card"
                />
                <StatTile
                  label="Leagues"
                  value={isLoadingSummary ? '—' : summary?.coverage.leaguesCovered ?? 0}
                  subValue={`${summary?.coverage.calibratedLeagues ?? 0} calibrated`}
                  tone="default"
                  surface="card"
                />
                <StatTile
                  label="Dataset"
                  value={
                    isLoadingSummary
                      ? '—'
                      : (summary?.coverage.historicalMatches ?? 0).toLocaleString()
                  }
                  subValue="Finished matches"
                  tone="default"
                  surface="card"
                />
              </div>
            </Card>
          </div>

        </section>
        {/* Proof points: hit rate, markets covered, free — section 3.9 */}
        <section className="grid grid-cols-1 sm:grid-cols-3 gap-3" aria-label="Why ApexTips">
          <StatTile
            label="Win rate"
            value={isLoadingSummary ? '—' : formatPct(winPct)}
            subValue={`${totalEvaluated.toLocaleString()} settled picks`}
            tone="accent"
            surface="card"
          />
          <StatTile
            label="Markets covered"
            value={isLoadingSummary ? '—' : summary?.markets?.length ?? 0}
            subValue="1X2, goals, BTTS & more"
            tone="default"
            surface="card"
          />
          <StatTile
            label="Free"
            value="Free"
            subValue="Today's tips, no fees"
            tone="default"
            surface="card"
          />
        </section>


        {/* Proof Grid: Market Breakdown + Recent Settled Verdicts */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          {/* Market Accuracy Breakdown */}
          <Card surface="elevated" padding="none" radius="2xl" className="lg:col-span-5 min-w-0 overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-theme-subdued flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-theme-main">Market Accuracy</h2>
              <span className="text-xs text-theme-dim tabular-nums whitespace-nowrap shrink-0">
                {summary?.markets?.length ?? 0} markets
              </span>
            </div>

            {isLoadingSummary ? (
              <div className="p-4 text-xs text-theme-dim">Loading...</div>
            ) : !summary || summary.markets.length === 0 ? (
              <div className="p-4 text-xs text-theme-dim">No settled markets yet.</div>
            ) : (
              <div className="divide-y divide-[var(--border-subdued)] flex-1">
                {summary.markets.map((m) => (
                  <div key={m.key} className="px-4 py-2.5 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs min-w-0">
                      <span className="font-medium text-theme-main truncate">{m.label}</span>
                      <div className="flex items-center gap-2 shrink-0 tabular-nums">
                        <span className="text-theme-dim">
                          {m.won}/{m.evaluated}
                        </span>
                        <span className="font-bold text-theme-primary min-w-[3rem] text-right">
                          {formatPct(m.winPct)}
                        </span>
                      </div>
                    </div>
                    <div className="h-1 w-full rounded-full bg-theme-subtle overflow-hidden">
                      <div
                        className="h-full rounded-full bg-theme-primary transition-[width] duration-200"
                        style={{ width: `${Math.min(100, Math.max(0, m.winPct))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Card>

          {/* Recent Settled Verdicts (Responsive Zero-Overflow Grid Ledger) */}
          <Card surface="elevated" padding="none" radius="2xl" className="lg:col-span-7 min-w-0 overflow-hidden flex flex-col">
            <div className="px-4 py-3 border-b border-theme-subdued flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-theme-main">Recent Settled Verdicts</h2>
              <span className="text-xs text-theme-dim whitespace-nowrap shrink-0">Full-time</span>
            </div>

            {isLoadingSummary ? (
              <div className="p-4 text-xs text-theme-dim">Loading...</div>
            ) : !summary || summary.recentVerdicts.length === 0 ? (
              <div className="p-4 text-xs text-theme-dim">No settled verdicts yet.</div>
            ) : (
              <div className="flex-1 flex flex-col min-w-0">
                {/* Column Headers (Desktop / Tablet) */}
                <div className="hidden sm:grid sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 bg-theme-card border-b border-theme-subdued text-xs font-medium text-theme-sub">
                  <span>Match</span>
                  <span>Pick</span>
                  <span className="text-right min-w-[6.75rem]">Score / Result</span>
                </div>

                <div className="divide-y divide-[var(--border-subdued)] flex-1 min-w-0">
                  {summary.recentVerdicts.map((v) => {
                    const isWon = v.outcome === 'WON';
                    return (
                      <div
                        key={v.id}
                        className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-2.5 hover:bg-theme-subtle/40 transition-colors min-w-0"
                      >
                        {/* Match + Date/League */}
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-xs font-semibold text-theme-main truncate">
                            {v.homeTeam} vs {v.awayTeam}
                          </div>
                          <div className="flex items-center gap-1.5 text-2xs text-theme-dim min-w-0">
                            <span className="shrink-0 tabular-nums">
                              {formatVerdictDate(v.matchDate)}
                            </span>
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{v.leagueName}</span>
                          </div>
                          {/* Pick on narrow viewports */}
                          <div className="sm:hidden text-2xs font-medium text-theme-sub truncate pt-0.5">
                            {v.pickLabel}
                          </div>
                        </div>

                        {/* Pick (Tablet / Desktop) */}
                        <div className="hidden sm:block min-w-0">
                          <span className="block text-xs font-medium text-theme-sub truncate" title={v.pickLabel}>
                            {v.pickLabel}
                          </span>
                        </div>

                        {/* Score + Result */}
                        <div className="shrink-0 flex items-center justify-end gap-3 tabular-nums min-w-[5.75rem] sm:min-w-[6.25rem]">
                          <span className="text-xs font-bold text-theme-main whitespace-nowrap">
                            {v.score.home} - {v.score.away}
                          </span>
                          <span
                            className={`inline-flex items-center justify-end gap-1 text-xs font-semibold w-[3.25rem] whitespace-nowrap ${
                              isWon ? 'text-theme-success' : 'text-theme-danger'
                            }`}
                          >
                            {isWon ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <XCircle className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>{isWon ? 'Won' : 'Lost'}</span>
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Card>
        </section>
        {/* Sign-in (last): value first, commitment second — section 3.9 */}
        <section className="max-w-xl mx-auto w-full">
          <h2 className="text-lg font-bold text-theme-main tracking-[-0.015em] text-center mb-3">
            Sign in to see today&apos;s tips
          </h2>
          {/* Inline Account Sign-In / Sign-Up Panel */}
          <div ref={authPanelRef} className="min-w-0">
            <Card surface="elevated" padding="lg" radius="2xl" className="h-full flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Lock className="w-4 h-4 text-theme-primary shrink-0" />
                  <h2 className="text-lg font-bold text-theme-main tracking-[-0.015em]">
                    {authMode === 'SIGN_IN' ? 'Sign in' : 'Create account'}
                  </h2>
                </div>

                <SegmentedTabs<AuthMode>
                  items={[
                    { id: 'SIGN_IN', label: 'Sign In' },
                    { id: 'SIGN_UP', label: 'Create Account' },
                  ]}
                  value={authMode}
                  onChange={handleSwitchMode}
                  variant="subtle"
                  size="sm"
                  fullWidth
                  ariaLabel="Authentication mode"
                />

                {authMode === 'SIGN_UP' && needsAdminBootstrap && (
                  <div className="px-3 py-2 rounded-xl bg-theme-primary-subtle border border-theme-accent/30 flex items-center gap-2 text-xs text-theme-main">
                    <ShieldCheck className="w-4 h-4 text-theme-primary shrink-0" />
                    <span>First account receives Administrator role.</span>
                  </div>
                )}

                {authError && (
                  <div
                    role="alert"
                    className="px-3 py-2 rounded-xl bg-rose-500/12 border border-rose-500/30 flex items-start gap-2 text-xs text-theme-danger font-medium"
                  >
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{authError}</span>
                  </div>
                )}
              </div>

              <form onSubmit={handleSubmit} className="space-y-3" noValidate>
                {authMode === 'SIGN_UP' && (
                  <div className="space-y-1">
                    <label
                      htmlFor="auth-name-input"
                      className="block text-xs font-medium text-theme-sub"
                    >
                      Full Name
                    </label>
                    <Input
                      id="auth-name-input"
                      type="text"
                      autoComplete="name"
                      placeholder="Alex Morgan"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      leftIcon={<UserIcon className="w-3.5 h-3.5" />}
                      disabled={isSubmitting}
                      required
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <label
                    htmlFor="auth-email-input"
                    className="block text-xs font-medium text-theme-sub"
                  >
                    Email Address
                  </label>
                  <Input
                    id="auth-email-input"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    leftIcon={<Mail className="w-3.5 h-3.5" />}
                    disabled={isSubmitting}
                    required
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="auth-password-input"
                    className="block text-xs font-medium text-theme-sub"
                  >
                    Password
                  </label>
                  <div className="relative">
                    <Input
                      id="auth-password-input"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete={authMode === 'SIGN_IN' ? 'current-password' : 'new-password'}
                      placeholder={authMode === 'SIGN_UP' ? 'At least 8 characters' : 'Enter password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      leftIcon={<Lock className="w-3.5 h-3.5" />}
                      className="pr-9"
                      disabled={isSubmitting}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-lg text-theme-sub hover:text-theme-main flex items-center justify-center cursor-pointer"
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                {authMode === 'SIGN_UP' && (
                  <>
                    <div className="space-y-1">
                      <label
                        htmlFor="auth-confirm-password-input"
                        className="block text-xs font-medium text-theme-sub"
                      >
                        Confirm Password
                      </label>
                      <Input
                        id="auth-confirm-password-input"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        placeholder="Re-enter password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        leftIcon={<Lock className="w-3.5 h-3.5" />}
                        disabled={isSubmitting}
                        required
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="auth-verification-code-input"
                          className="block text-xs font-medium text-theme-sub"
                        >
                          Email Verification Code
                        </label>
                        <button
                          type="button"
                          onClick={() => void handleRequestVerificationCode()}
                          disabled={isSendingCode || isSubmitting}
                          className="text-2xs font-semibold text-theme-primary hover:underline cursor-pointer disabled:opacity-50"
                        >
                          {isSendingCode ? 'Sending...' : 'Send Code'}
                        </button>
                      </div>
                      <Input
                        id="auth-verification-code-input"
                        type="text"
                        inputMode="numeric"
                        maxLength={6}
                        autoComplete="one-time-code"
                        placeholder="6-digit verification code"
                        value={verificationCode}
                        onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        leftIcon={<ShieldCheck className="w-3.5 h-3.5" />}
                        disabled={isSubmitting}
                        required
                      />
                      {verificationNotice && (
                        <p className="text-2xs text-theme-success font-medium">
                          {verificationNotice}
                        </p>
                      )}
                    </div>
                  </>
                )}

                <Button
                  id="auth-submit-btn"
                  type="submit"
                  variant="primary"
                  size="lg"
                  fullWidth
                  disabled={isSubmitting}
                >
                  <span>
                    {isSubmitting
                      ? authMode === 'SIGN_IN'
                        ? 'Signing in...'
                        : 'Creating account...'
                      : authMode === 'SIGN_IN'
                      ? 'Sign In'
                      : 'Create Account'}
                  </span>
                </Button>
              </form>
            </Card>
          </div>
        </section>
      </main>

      <footer className="border-t border-theme-subdued py-3 px-4">
        <div className="w-full max-w-6xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-theme-dim">
          <span>Apex predictions</span>
          <span className="text-center">
            Tips are model outputs, not guarantees. 18+. Bet responsibly.
          </span>
          <span className="tabular-nums">Settled match ledger</span>
        </div>
      </footer>
    </div>
  );
};
