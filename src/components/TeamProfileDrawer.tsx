import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowLeft,
  BarChart3,
  Calendar,
  ChevronRight,
  Copy,
  Check,
  RefreshCw,
  Shield,
  Target,
  TrendingDown,
  TrendingUp,
  Trophy,
  X,
} from 'lucide-react';
import {
  Fixture,
  TeamProfileDTO,
} from '../core/types.js';
import {
  COHORT_LABELS,
  formatPct,
  formatSigned,
  getZoneToneClass,
  HomeAwaySplitCard,
  SingleTeamEloChart,
  StandingAppearanceCard,
  toMinimalFixtureFromMatchRecord,
} from './teamProfile/TeamProfileWidgets.js';
import { EngineService } from '../services/engineService.js';
import { useTeamProfile } from '../core/teamProfileContext.js';
import { BACK_LAYER_PRIORITY, useBackNavigationLayer } from '../core/mobileBackNavigation.js';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FormSparkline,
  PaginationBar,
  SectionHeader,
  SegmentedTabs,
  Select,
  TeamAvatar,
  TeamName,
} from './ui/index.js';

export interface TeamProfileDrawerProps {
  onSelectDetail: (fixture: Fixture) => void;
  isLoadDataEnabled: boolean;
  zIndex?: number;
  isTopLayer?: boolean;
}

type ProfileTab = 'OVERVIEW' | 'MATCHES' | 'SPLITS' | 'STANDINGS';
type MatchScopeFilter = 'ALL' | 'UPCOMING' | 'RESULTS';
type VenueFilter = 'ALL' | 'HOME' | 'AWAY';

/* -------------------------------------------------------------------------- */
/*  Full-Screen Team Profile Drawer                                           */
/* -------------------------------------------------------------------------- */

export const TeamProfileDrawer: React.FC<TeamProfileDrawerProps> = ({
  onSelectDetail,
  isLoadDataEnabled,
  zIndex = 115,
  isTopLayer = true,
}) => {
  const {
    isOpen,
    activeTarget,
    stackDepth,
    canGoBack,
    goBackTeamProfile,
    closeTeamProfile,
  } = useTeamProfile();

  useBackNavigationLayer({
    isOpen,
    priority: isTopLayer
      ? BACK_LAYER_PRIORITY.DRAWER_DETAIL_TOP
      : BACK_LAYER_PRIORITY.DRAWER_DETAIL,
    steps: Math.max(1, stackDepth),
    isTopLayer,
    onBack: () => {
      if (canGoBack) {
        goBackTeamProfile();
      } else {
        closeTeamProfile();
      }
    },
  });

  const [activeTab, setActiveTab] = useState<ProfileTab>('OVERVIEW');
  const [profile, setProfile] = useState<TeamProfileDTO | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isBlocked, setIsBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedName, setCopiedName] = useState(false);

  // Overview & Matches filters & pagination
  const [seasonFilter, setSeasonFilter] = useState<'CURRENT' | 'ALL'>('CURRENT');
  const [overviewPage, setOverviewPage] = useState(1);
  const [overviewPageSize, setOverviewPageSize] = useState(10);
  const [matchScope, setMatchScope] = useState<MatchScopeFilter>('ALL');
  const [venueFilter, setVenueFilter] = useState<VenueFilter>('ALL');
  const [compFilter, setCompFilter] = useState<string>('ALL');
  const [matchesPage, setMatchesPage] = useState(1);
  const [matchesPageSize, setMatchesPageSize] = useState(15);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const targetKey = activeTarget
    ? `${activeTarget.teamName}::${activeTarget.leagueCode || ''}::${activeTarget.leagueName || ''}`
    : '';

  const fetchProfile = useCallback(
    async (force = false, signal?: AbortSignal) => {
      if (!activeTarget) return;
      if (!isLoadDataEnabled) {
        setIsBlocked(true);
        setIsLoading(false);
        return;
      }

      setIsBlocked(false);
      setIsLoading(true);
      setError(null);

      const res = await EngineService.getTeamProfile(
        {
          name: activeTarget.teamName,
          leagueCode: activeTarget.leagueCode,
          leagueName: activeTarget.leagueName,
          fixtureId: activeTarget.fixtureId,
          badge: activeTarget.badge,
          force,
        },
        { signal }
      );

      if (signal?.aborted) return;

      if (res.sqliteBlocked) {
        setIsBlocked(true);
        setIsLoading(false);
        return;
      }

      if (res.success && res.profile) {
        setProfile(res.profile);
        setError(null);
      } else {
        setError(res.error || 'Could not load team information.');
      }
      setIsLoading(false);
    },
    [activeTarget, isLoadDataEnabled]
  );

  // Reset UI tab/filters and fetch whenever activeTarget changes
  useEffect(() => {
    if (!isOpen || !activeTarget) {
      setProfile(null);
      setError(null);
      return;
    }

    setActiveTab('OVERVIEW');
    setSeasonFilter('CURRENT');
    setOverviewPage(1);
    setMatchScope('ALL');
    setVenueFilter('ALL');
    setCompFilter('ALL');
    setMatchesPage(1);
    scrollRef.current?.scrollTo({ top: 0 });

    const controller = new AbortController();
    void fetchProfile(false, controller.signal);

    return () => {
      controller.abort();
    };
  }, [isOpen, targetKey, fetchProfile]);

  // Lock document scroll & bind Escape when this drawer is the topmost layer
  useEffect(() => {
    if (!isOpen) return;

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      drawerRef.current?.focus({ preventScroll: true });
    }, 0);

    return () => {
      window.clearTimeout(focusTimer);
      document.documentElement.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isTopLayer) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (canGoBack) {
        goBackTeamProfile();
      } else {
        closeTeamProfile();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isTopLayer, canGoBack, goBackTeamProfile, closeTeamProfile]);

  const handleCopyTeamName = useCallback(() => {
    const name = profile?.teamName || activeTarget?.teamName;
    if (!name || !navigator.clipboard) return;
    navigator.clipboard.writeText(name).then(() => {
      setCopiedName(true);
      window.setTimeout(() => setCopiedName(false), 1600);
    }).catch(() => {});
  }, [profile?.teamName, activeTarget?.teamName]);

  const displayName = profile?.teamName || activeTarget?.teamName || '';
  const displayBadge = profile?.badge || activeTarget?.badge;
  const cohortNote = profile?.cohort ? COHORT_LABELS[profile.cohort] || '' : '';
  const subtitleParts = useMemo(() => {
    const parts: string[] = [];
    const league = profile?.primaryLeagueName || activeTarget?.leagueName || activeTarget?.leagueCode;
    if (league) parts.push(league);
    if (profile?.country && profile.country.toLowerCase() !== 'world') parts.push(profile.country);
    if (cohortNote) parts.push(cohortNote);
    if (profile?.competitions && profile.competitions.length > 1) {
      parts.push(`${profile.competitions.length} competitions`);
    }
    return parts;
  }, [profile, activeTarget, cohortNote]);

  const primaryStanding = profile?.standings[0] || null;
  const recentFiveEloDelta = useMemo(() => {
    const trend = profile?.eloTrend || [];
    if (trend.length === 0) return null;
    return trend[trend.length - 1].eloAfter - trend[0].eloBefore;
  }, [profile?.eloTrend]);

  const filteredUpcoming = useMemo(() => {
    const list = profile?.liveAndUpcoming || [];
    if (venueFilter === 'ALL') return list;
    return list.filter((f) => {
      const isHome = f.homeTeam.trim().toLowerCase() === displayName.toLowerCase();
      return venueFilter === 'HOME' ? isHome : !isHome;
    });
  }, [profile?.liveAndUpcoming, venueFilter, displayName]);

  const hasOlderSeasons = Boolean(
    profile && profile.recentMatches.length > profile.currentSeasonMatchCount && profile.currentSeasonMatchCount > 0
  );
  const effectiveSeasonScope: 'CURRENT' | 'ALL' =
    seasonFilter === 'CURRENT' && (profile?.currentSeasonMatchCount ?? 0) > 0 ? 'CURRENT' : 'ALL';

  const overviewMatches = useMemo(() => {
    const all = profile?.recentMatches || [];
    if (effectiveSeasonScope === 'CURRENT' && profile?.currentSeason) {
      return all.filter((m) => m.season === profile.currentSeason);
    }
    return all;
  }, [profile?.recentMatches, profile?.currentSeason, effectiveSeasonScope]);

  const totalOverviewPages = Math.max(1, Math.ceil(overviewMatches.length / overviewPageSize));
  const safeOverviewPage = Math.min(overviewPage, totalOverviewPages);
  const paginatedOverviewMatches = useMemo(() => {
    const start = (safeOverviewPage - 1) * overviewPageSize;
    return overviewMatches.slice(start, start + overviewPageSize);
  }, [overviewMatches, safeOverviewPage, overviewPageSize]);

  const filteredRecentMatches = useMemo(() => {
    let list = profile?.recentMatches || [];
    if (effectiveSeasonScope === 'CURRENT' && profile?.currentSeason) {
      list = list.filter((m) => m.season === profile.currentSeason);
    }
    if (venueFilter !== 'ALL') {
      list = list.filter((m) => (venueFilter === 'HOME' ? m.isHome : !m.isHome));
    }
    if (compFilter !== 'ALL') {
      list = list.filter((m) => m.competition === compFilter);
    }
    return list;
  }, [profile?.recentMatches, profile?.currentSeason, effectiveSeasonScope, venueFilter, compFilter]);

  const totalResultPages = Math.max(1, Math.ceil(filteredRecentMatches.length / matchesPageSize));
  const safeMatchesPage = Math.min(matchesPage, totalResultPages);
  const paginatedRecentMatches = useMemo(() => {
    const start = (safeMatchesPage - 1) * matchesPageSize;
    return filteredRecentMatches.slice(start, start + matchesPageSize);
  }, [filteredRecentMatches, safeMatchesPage, matchesPageSize]);

  if (!isOpen || !activeTarget || typeof document === 'undefined') {
    return null;
  }

  const nextMatch = profile?.liveAndUpcoming[0] || null;

  return createPortal(
    <div
      ref={drawerRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="team-profile-title"
      data-team-profile-drawer="true"
      style={{ zIndex }}
      className="fixed inset-0 bg-theme-bg text-theme-main flex flex-col overflow-hidden font-sans panel-fade-enter focus:outline-none"
    >
      {/* Top Fixed Header */}
      <header className="shrink-0 bg-theme-card-elevated border-b border-theme-subdued">
        <div className="max-w-5xl mx-auto px-3 sm:px-6 pt-3 pb-2.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2.5 min-w-0">
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <button
                type="button"
                onClick={canGoBack ? goBackTeamProfile : closeTeamProfile}
                aria-label={canGoBack ? 'Back to previous team' : 'Close team profile'}
                title={canGoBack ? 'Back to previous team (Esc)' : 'Back'}
                className={`h-10 rounded-xl border border-theme-subdued bg-theme-card hover:bg-theme-subtle flex items-center justify-center text-theme-main transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  canGoBack ? 'px-2.5 sm:px-3 gap-1.5' : 'w-10'
                }`}
              >
                <ArrowLeft className="w-4 h-4 shrink-0" />
                {canGoBack && (
                  <span className="hidden sm:inline text-xs font-semibold">Back</span>
                )}
              </button>

              <TeamAvatar src={displayBadge} name={displayName} size="lg" />

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <h1
                    id="team-profile-title"
                    className="text-base sm:text-xl font-bold text-theme-main tracking-[-0.02em] truncate"
                  >
                    {displayName}
                  </h1>
                  <button
                    type="button"
                    onClick={handleCopyTeamName}
                    title="Copy team name"
                    aria-label="Copy team name"
                    className="w-6 h-6 rounded-md text-theme-dim hover:text-theme-main hover:bg-theme-subtle flex items-center justify-center transition-colors cursor-pointer shrink-0"
                  >
                    {copiedName ? (
                      <Check className="w-3.5 h-3.5 text-theme-success" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                  </button>
                </div>

                {subtitleParts.length > 0 ? (
                  <p className="text-xs text-theme-sub truncate mt-0.5">
                    {subtitleParts.join(' · ')}
                  </p>
                ) : (
                  <p className="text-xs text-theme-dim truncate mt-0.5">
                    Club profile & performance analytics
                  </p>
                )}
              </div>
            </div>

            {/* Right Header Quick KPIs + Controls */}
            <div className="flex items-center gap-2 shrink-0">
              {profile && (
                <div className="hidden md:flex items-center gap-4 pr-2 border-r border-theme-subdued tabular-nums">
                  {primaryStanding && (
                    <div className="text-right">
                      <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim font-medium">
                        Rank
                      </div>
                      <div className="text-sm font-bold text-theme-main">
                        #{primaryStanding.rank}{' '}
                        <span className="text-xs font-normal text-theme-sub">
                          / {primaryStanding.totalTeams}
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="text-right">
                    <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim font-medium">
                      Elo
                    </div>
                    <div className="text-sm font-bold text-theme-primary">
                      {profile.eloRating}
                    </div>
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => void fetchProfile(true)}
                disabled={isLoading}
                aria-label="Refresh team profile"
                title="Refresh team profile"
                className="w-10 h-10 rounded-xl border border-theme-subdued bg-theme-card hover:bg-theme-subtle flex items-center justify-center text-theme-sub hover:text-theme-main transition-colors cursor-pointer disabled:opacity-50 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              </button>

              <button
                type="button"
                onClick={closeTeamProfile}
                aria-label="Close team profile"
                title="Close (Esc)"
                className="w-10 h-10 rounded-xl border border-theme-subdued bg-theme-card hover:bg-theme-subtle flex items-center justify-center text-theme-sub hover:text-theme-main transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Sub-navigation Tabs */}
          <div className="flex items-center justify-between gap-2 min-w-0">
            <SegmentedTabs
              value={activeTab}
              onChange={(val) => {
                setActiveTab(val as ProfileTab);
                scrollRef.current?.scrollTo({ top: 0 });
              }}
              size="sm"
              className="max-w-full"
              items={[
                { id: 'OVERVIEW', label: 'Overview' },
                {
                  id: 'MATCHES',
                  label: 'Matches',
                  count: profile
                    ? profile.liveAndUpcoming.length + profile.recentMatches.length
                    : undefined,
                },
                {
                  id: 'SPLITS',
                  label: (
                    <>
                      <span className="sm:hidden">Stats</span>
                      <span className="hidden sm:inline">Stats &amp; Splits</span>
                    </>
                  ),
                },
                {
                  id: 'STANDINGS',
                  label: (
                    <>
                      <span className="sm:hidden">Table</span>
                      <span className="hidden sm:inline">Standings &amp; Model</span>
                    </>
                  ),
                  count: profile?.standings.length ? profile.standings.length : undefined,
                },
              ]}
            />
          </div>
        </div>
      </header>

      {/* Main Scrollable Viewport */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto overscroll-contain"
      >
        <div className="max-w-5xl mx-auto px-3 sm:px-6 py-4 sm:py-5 space-y-4 pb-10">
          {isBlocked ? (
            <EmptyState
              icon={<Shield className="w-5 h-5" />}
              title="Database Loading Paused"
              description="Turn Load Data ON in the workspace to query full club analytics, Elo trajectories, standings, and match logs."
              minHeight="min-h-[16rem]"
            />
          ) : isLoading && !profile ? (
            <div className="space-y-4 animate-pulse">
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                {[0, 1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="h-22 rounded-2xl bg-theme-card border border-theme-subdued"
                  />
                ))}
              </div>
              <div className="h-32 rounded-2xl bg-theme-card border border-theme-subdued" />
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
                <div className="lg:col-span-7 h-64 rounded-2xl bg-theme-card border border-theme-subdued" />
                <div className="lg:col-span-5 h-64 rounded-2xl bg-theme-card border border-theme-subdued" />
              </div>
            </div>
          ) : error && !profile ? (
            <EmptyState
              icon={<Activity className="w-5 h-5" />}
              title="Could Not Load Team Information"
              description={error}
              actions={
                <Button variant="secondary" size="sm" onClick={() => void fetchProfile(true)}>
                  Retry
                </Button>
              }
              minHeight="min-h-[16rem]"
            />
          ) : profile ? (
            <>
              {/* ============================================================ */}
              {/* TAB 1: OVERVIEW                                              */}
              {/* ============================================================ */}
              {activeTab === 'OVERVIEW' && (
                <div className="space-y-4">
                  {/* 4-Tile KPI Summary */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
                    {/* Tile 1: League Rank & Points */}
                    <div className="px-3.5 py-3 rounded-2xl bg-theme-card border border-theme-subdued min-w-0">
                      <div className="text-xs font-medium text-theme-dim">League Position</div>
                      <div className="text-xl font-bold text-theme-main leading-tight mt-1">
                        {primaryStanding
                          ? `#${primaryStanding.rank} / ${primaryStanding.totalTeams}`
                          : 'Unranked'}
                      </div>
                      <div className="text-2xs text-theme-sub mt-0.5 truncate">
                        {primaryStanding
                          ? `${primaryStanding.points} pts · ${primaryStanding.ppg.toFixed(2)} PPG · ${primaryStanding.played} MP`
                          : profile.splits.overall.matchesPlayed > 0
                          ? `${profile.splits.overall.ppg.toFixed(2)} PPG in ${profile.splits.overall.matchesPlayed}M`
                          : 'No active table'}
                      </div>
                    </div>

                    {/* Tile 2: Elo & Attack/Defense Strength */}
                    <div className="px-3.5 py-3 rounded-2xl bg-theme-card border border-theme-subdued min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-medium text-theme-dim">Elo Rating</span>
                        {recentFiveEloDelta !== null && recentFiveEloDelta !== 0 && (
                          <span
                            className={`text-2xs font-bold ${
                              recentFiveEloDelta > 0
                                ? 'text-theme-success'
                                : 'text-theme-danger'
                            }`}
                          >
                            {formatSigned(recentFiveEloDelta)}
                          </span>
                        )}
                      </div>
                      <div className="text-xl font-bold text-theme-primary leading-tight mt-1">
                        {profile.eloRating}
                      </div>
                      <div className="text-2xs text-theme-sub mt-0.5 truncate">
                        Att {profile.attackStrength.toFixed(2)} · Def {profile.defenseStrength.toFixed(2)}
                        {profile.restDays !== undefined ? ` · ${profile.restDays}d rest` : ''}
                      </div>
                    </div>

                    {/* Tile 3: Recent Form Trajectory */}
                    <div className="px-3.5 py-3 rounded-2xl bg-theme-card border border-theme-subdued min-w-0">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-medium text-theme-dim">Recent Form</span>
                        {profile.formTrend && (
                          <FormSparkline trend={profile.formTrend} teamName={profile.teamName} size="xs" />
                        )}
                      </div>
                      <div className="flex items-center gap-1 mt-1.5">
                        {(profile.recentMatches.slice(0, 5).length > 0
                          ? profile.recentMatches.slice(0, 5).map((m) => m.result)
                          : primaryStanding?.form?.slice(0, 5) || []
                        ).map((res, idx) => (
                          <span
                            key={idx}
                            className={`w-5 h-5 rounded-md text-xs font-bold flex items-center justify-center leading-none ${
                              res === 'W'
                                ? 'bg-theme-success-subtle text-theme-success'
                                : res === 'D'
                                ? 'bg-theme-warning-subtle text-theme-warning'
                                : 'bg-theme-danger-subtle text-theme-danger'
                            }`}
                          >
                            {res}
                          </span>
                        ))}
                        {profile.recentMatches.length === 0 && !primaryStanding?.form?.length && (
                          <span className="text-sm font-semibold text-theme-dim">—</span>
                        )}
                      </div>
                      <div className="text-2xs text-theme-sub mt-1 truncate">
                        {profile.formTrend
                          ? `${profile.formTrend.label} · ${formatPct(profile.splits.overall.winRatePct)} win`
                          : `${profile.splits.overall.wins}W-${profile.splits.overall.draws}D-${profile.splits.overall.losses}L`}
                      </div>
                    </div>

                    {/* Tile 4: Scoring & Defense Averages */}
                    <div className="px-3.5 py-3 rounded-2xl bg-theme-card border border-theme-subdued min-w-0">
                      <div className="text-xs font-medium text-theme-dim">Goal Profile</div>
                      <div className="text-xl font-bold text-theme-main leading-tight mt-1">
                        {profile.splits.overall.matchesPlayed > 0
                          ? `${profile.splits.overall.avgGoalsFor.toFixed(2)} : ${profile.splits.overall.avgGoalsAgainst.toFixed(2)}`
                          : '—'}
                      </div>
                      <div className="text-2xs text-theme-sub mt-0.5 truncate">
                        CS {formatPct(profile.splits.overall.cleanSheetPct)} · BTTS {formatPct(profile.splits.overall.bttsPct)} · O2.5 {formatPct(profile.splits.overall.over25Pct)}
                      </div>
                    </div>
                  </div>

                  {/* Next / Live Match Highlight */}
                  {nextMatch && (
                    <Card
                      surface="interactive"
                      padding="md"
                      radius="2xl"
                      onClick={() => onSelectDetail(nextMatch)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectDetail(nextMatch);
                        }
                      }}
                      className="cursor-pointer group"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1.5 flex-1">
                          <div className="flex items-center gap-2 text-xs text-theme-sub tabular-nums flex-wrap">
                            {nextMatch.status === 'LIVE' ? (
                              <span className="inline-flex items-center gap-1 font-bold text-theme-live uppercase tracking-[0.04em]">
                                <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                                LIVE {nextMatch.minute ? `${nextMatch.minute}'` : ''}
                              </span>
                            ) : (
                              <span className="font-semibold text-theme-primary uppercase tracking-[0.04em]">
                                Next Match
                              </span>
                            )}
                            <span aria-hidden="true">·</span>
                            <span className="font-medium truncate">{nextMatch.leagueName || nextMatch.league}</span>
                            <span aria-hidden="true">·</span>
                            <span>
                              {nextMatch.matchDate} {nextMatch.kickOffTime}
                            </span>
                          </div>

                          <div className="flex items-center gap-2.5 flex-wrap text-base sm:text-lg font-bold text-theme-main">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TeamAvatar src={nextMatch.homeBadge} name={nextMatch.homeTeam} size="sm" />
                              <TeamName
                                name={nextMatch.homeTeam}
                                badge={nextMatch.homeBadge}
                                leagueCode={nextMatch.league}
                                leagueName={nextMatch.leagueName}
                                disabled
                                className={
                                  nextMatch.homeTeam.toLowerCase() === displayName.toLowerCase()
                                    ? 'text-theme-primary'
                                    : ''
                                }
                              />
                            </div>
                            <span className="text-sm font-semibold text-theme-dim tabular-nums">
                              {nextMatch.score && nextMatch.score.home !== undefined
                                ? `${nextMatch.score.home} – ${nextMatch.score.away}`
                                : 'vs'}
                            </span>
                            <div className="flex items-center gap-1.5 min-w-0">
                              <TeamAvatar src={nextMatch.awayBadge} name={nextMatch.awayTeam} size="sm" />
                              <TeamName
                                name={nextMatch.awayTeam}
                                badge={nextMatch.awayBadge}
                                leagueCode={nextMatch.league}
                                leagueName={nextMatch.leagueName}
                                disabled
                                className={
                                  nextMatch.awayTeam.toLowerCase() === displayName.toLowerCase()
                                    ? 'text-theme-primary'
                                    : ''
                                }
                              />
                            </div>
                          </div>
                        </div>

                        {nextMatch.prediction && (
                          <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 tabular-nums border-t sm:border-t-0 pt-2 sm:pt-0 border-theme-subdued">
                            <div className="text-left sm:text-right">
                              <div className="text-xs font-semibold text-theme-model-pick">
                                {nextMatch.prediction.mostLikelyOutcome?.selection || 'Model Outlook'}
                              </div>
                              <div className="text-2xs text-theme-sub">
                                xG {nextMatch.prediction.homeXG?.toFixed(2)} – {nextMatch.prediction.awayXG?.toFixed(2)}
                                {nextMatch.prediction.mostLikelyOutcome?.probability
                                  ? ` · ${(nextMatch.prediction.mostLikelyOutcome.probability * 100).toFixed(0)}%`
                                  : ''}
                              </div>
                            </div>
                            <ChevronRight className="w-4 h-4 text-theme-dim group-hover:text-theme-primary transition-colors shrink-0" />
                          </div>
                        )}
                      </div>
                    </Card>
                  )}

                  {/* Two-Column Core Analytics: Elo Trajectory + Home/Away Split */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
                    <div className="lg:col-span-7 min-w-0">
                      <SingleTeamEloChart
                        teamName={profile.teamName}
                        currentElo={profile.eloRating}
                        trend={profile.eloTrend}
                      />
                    </div>
                    <div className="lg:col-span-5 min-w-0">
                      <HomeAwaySplitCard
                        overall={profile.splits.overall}
                        home={profile.splits.home}
                        away={profile.splits.away}
                      />
                    </div>
                  </div>

                  {/* Current Season Results & Form Ledger with Pagination */}
                  <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                    <div className="px-3.5 py-2.5 border-b border-theme-subdued flex flex-wrap items-center justify-between gap-2">
                      <SectionHeader
                        title={
                          effectiveSeasonScope === 'CURRENT' && profile.currentSeason
                            ? `Season Results (${profile.currentSeason})`
                            : 'Match Results'
                        }
                        icon={<Calendar className="w-4 h-4 text-theme-primary" />}
                        size="sm"
                      />
                      <div className="flex items-center gap-2.5 flex-wrap">
                        {hasOlderSeasons && (
                          <SegmentedTabs
                            value={effectiveSeasonScope}
                            onChange={(v) => {
                              setSeasonFilter(v as 'CURRENT' | 'ALL');
                              setOverviewPage(1);
                              setMatchesPage(1);
                            }}
                            size="xs"
                            items={[
                              { id: 'CURRENT', label: profile.currentSeason || 'Current' },
                              { id: 'ALL', label: `All (${profile.recentMatches.length})` },
                            ]}
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => setActiveTab('MATCHES')}
                          className="text-xs font-semibold text-theme-primary hover:underline cursor-pointer"
                        >
                          Full Matches &amp; Filters
                        </button>
                      </div>
                    </div>

                    {overviewMatches.length === 0 ? (
                      <div className="py-8 px-4 text-center text-xs text-theme-sub">
                        No finished match results recorded for {profile.teamName}.
                      </div>
                    ) : (
                      <>
                        <div className="divide-y divide-[var(--border-subdued)]">
                          {paginatedOverviewMatches.map((m) => {
                            const linkedFixture = toMinimalFixtureFromMatchRecord(m);
                            const resCls =
                              m.result === 'W'
                                ? 'bg-theme-success-subtle text-theme-success'
                                : m.result === 'D'
                                ? 'bg-theme-warning-subtle text-theme-warning'
                                : 'bg-theme-danger-subtle text-theme-danger';
                            return (
                              <div
                                key={m.id}
                                role={linkedFixture ? 'button' : undefined}
                                tabIndex={linkedFixture ? 0 : undefined}
                                onClick={() => linkedFixture && onSelectDetail(linkedFixture)}
                                onKeyDown={(e) => {
                                  if (linkedFixture && (e.key === 'Enter' || e.key === ' ')) {
                                    e.preventDefault();
                                    onSelectDetail(linkedFixture);
                                  }
                                }}
                                className={`px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs tabular-nums min-w-0 ${
                                  linkedFixture
                                    ? 'cursor-pointer hover:bg-theme-card-elevated transition-colors'
                                    : ''
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                  <span
                                    className={`w-5 h-5 rounded-md text-2xs font-bold flex items-center justify-center shrink-0 ${resCls}`}
                                  >
                                    {m.result}
                                  </span>
                                  <span className="text-2xs font-semibold text-theme-dim w-4 text-center shrink-0">
                                    {m.isHome ? 'H' : 'A'}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1 min-w-0">
                                      <span className="text-theme-dim shrink-0">vs</span>
                                      <TeamName
                                        name={m.opponent}
                                        leagueCode={m.leagueCode}
                                        leagueName={m.competition}
                                        disabled={Boolean(linkedFixture)}
                                        className="font-semibold text-sm text-theme-main truncate"
                                      />
                                    </div>
                                    <div className="text-2xs text-theme-dim truncate">
                                      {m.date} · {m.competition}
                                    </div>
                                  </div>
                                </div>

                                <div className="flex items-center gap-3 shrink-0">
                                  {m.prediction && m.prediction.outcomeState && m.prediction.outcomeState !== 'VOID' && (
                                    <span
                                      className={`hidden sm:inline text-2xs font-semibold ${
                                        m.prediction.outcomeState === 'WON'
                                          ? 'text-theme-success'
                                          : 'text-theme-danger'
                                      }`}
                                      title={`Model predicted: ${m.prediction.tipName}`}
                                    >
                                      {m.prediction.tipName} · {m.prediction.outcomeState === 'WON' ? 'Hit' : 'Miss'}
                                    </span>
                                  )}
                                  <span className="text-sm font-bold text-theme-main w-11 text-right">
                                    {m.homeScore}–{m.awayScore}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        <PaginationBar
                          embedded
                          currentPage={safeOverviewPage}
                          totalPages={totalOverviewPages}
                          totalItems={overviewMatches.length}
                          startIndex={(safeOverviewPage - 1) * overviewPageSize + 1}
                          endIndex={Math.min(
                            safeOverviewPage * overviewPageSize,
                            overviewMatches.length
                          )}
                          pageSize={overviewPageSize}
                          pageSizeOptions={[5, 10, 20]}
                          onPageChange={setOverviewPage}
                          onPageSizeChange={(sz) => {
                            setOverviewPageSize(sz);
                            setOverviewPage(1);
                          }}
                          itemLabel="matches"
                        />
                      </>
                    )}
                  </Card>
                </div>
              )}

              {/* ============================================================ */}
              {/* TAB 2: MATCHES (UPCOMING + FULL HISTORY)                     */}
              {/* ============================================================ */}
              {activeTab === 'MATCHES' && (
                <div className="space-y-3">
                  {/* Filters Toolbar */}
                  <Card surface="default" padding="sm" radius="2xl">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <SegmentedTabs
                        value={matchScope}
                        onChange={(v) => {
                          setMatchScope(v as MatchScopeFilter);
                          setMatchesPage(1);
                        }}
                        size="sm"
                        items={[
                          { id: 'ALL', label: 'All' },
                          { id: 'UPCOMING', label: `Upcoming (${profile.liveAndUpcoming.length})` },
                          { id: 'RESULTS', label: `Results (${profile.recentMatches.length})` },
                        ]}
                      />

                      <div className="flex flex-wrap items-center gap-2">
                        {hasOlderSeasons && (
                          <SegmentedTabs
                            value={effectiveSeasonScope}
                            onChange={(v) => {
                              setSeasonFilter(v as 'CURRENT' | 'ALL');
                              setOverviewPage(1);
                              setMatchesPage(1);
                            }}
                            size="xs"
                            items={[
                              { id: 'CURRENT', label: profile.currentSeason || 'Current' },
                              { id: 'ALL', label: 'All Seasons' },
                            ]}
                          />
                        )}

                        <SegmentedTabs
                          value={venueFilter}
                          onChange={(v) => {
                            setVenueFilter(v as VenueFilter);
                            setMatchesPage(1);
                          }}
                          size="xs"
                          items={[
                            { id: 'ALL', label: 'All Venues' },
                            { id: 'HOME', label: 'Home' },
                            { id: 'AWAY', label: 'Away' },
                          ]}
                        />

                        {profile.competitions.length > 1 && (
                          <Select
                            selectSize="sm"
                            surface="card"
                            value={compFilter}
                            onChange={(e) => {
                              setCompFilter(e.target.value);
                              setMatchesPage(1);
                            }}
                            aria-label="Filter matches by competition"
                            options={[
                              { value: 'ALL', label: 'All Competitions' },
                              ...profile.competitions.map((c) => ({ value: c, label: c })),
                            ]}
                          />
                        )}
                      </div>
                    </div>
                  </Card>

                  {/* Live & Upcoming Section */}
                  {(matchScope === 'ALL' || matchScope === 'UPCOMING') && (
                    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-theme-subdued flex items-center justify-between gap-2">
                        <SectionHeader title="Upcoming & Live Fixtures" size="sm" />
                        <span className="text-2xs text-theme-dim tabular-nums">
                          {filteredUpcoming.length} scheduled
                        </span>
                      </div>

                      {filteredUpcoming.length === 0 ? (
                        <div className="py-6 px-4 text-center text-xs text-theme-sub">
                          No upcoming fixtures matched your filter.
                        </div>
                      ) : (
                        <div className="divide-y divide-[var(--border-subdued)]">
                          {filteredUpcoming.map((f) => {
                            const isLive = f.status === 'LIVE';
                            return (
                              <div
                                key={f.id}
                                role="button"
                                tabIndex={0}
                                onClick={() => onSelectDetail(f)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    onSelectDetail(f);
                                  }
                                }}
                                className="px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-theme-card-elevated transition-colors cursor-pointer"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex items-center gap-1.5 text-2xs text-theme-sub tabular-nums flex-wrap">
                                    {isLive && (
                                      <span className="font-bold text-theme-live uppercase">
                                        LIVE {f.minute ? `${f.minute}'` : ''}
                                      </span>
                                    )}
                                    <span className="font-medium">{f.leagueName || f.league}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {f.matchDate} {f.kickOffTime}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-2 text-sm font-semibold text-theme-main flex-wrap">
                                    <TeamName
                                      name={f.homeTeam}
                                      badge={f.homeBadge}
                                      leagueCode={f.league}
                                      leagueName={f.leagueName}
                                      disabled
                                      className={f.homeTeam.toLowerCase() === displayName.toLowerCase() ? 'text-theme-primary' : ''}
                                    />
                                    <span className="text-theme-dim font-normal text-xs">
                                      {f.score && f.score.home !== undefined
                                        ? `${f.score.home} – ${f.score.away}`
                                        : 'vs'}
                                    </span>
                                    <TeamName
                                      name={f.awayTeam}
                                      badge={f.awayBadge}
                                      leagueCode={f.league}
                                      leagueName={f.leagueName}
                                      disabled
                                      className={f.awayTeam.toLowerCase() === displayName.toLowerCase() ? 'text-theme-primary' : ''}
                                    />
                                  </div>
                                </div>

                                <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 tabular-nums">
                                  {f.prediction?.mostLikelyOutcome && (
                                    <span className="text-xs font-semibold text-theme-model-pick">
                                      {f.prediction.mostLikelyOutcome.selection} ·{' '}
                                      {(f.prediction.mostLikelyOutcome.probability * 100).toFixed(0)}%
                                    </span>
                                  )}
                                  <ChevronRight className="w-4 h-4 text-theme-dim" />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </Card>
                  )}

                  {/* Finished Results Section */}
                  {(matchScope === 'ALL' || matchScope === 'RESULTS') && (
                    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-theme-subdued flex items-center justify-between gap-2">
                        <SectionHeader title="Match Results & Telemetry" size="sm" />
                        <span className="text-2xs text-theme-dim tabular-nums">
                          {filteredRecentMatches.length} matches
                        </span>
                      </div>

                      {filteredRecentMatches.length === 0 ? (
                        <div className="py-8 px-4 text-center text-xs text-theme-sub">
                          No historical results matched your active filters.
                        </div>
                      ) : (
                        <>
                          <div className="divide-y divide-[var(--border-subdued)]">
                            {paginatedRecentMatches.map((m) => {
                              const linkedFixture = toMinimalFixtureFromMatchRecord(m);
                              const resCls =
                                m.result === 'W'
                                  ? 'bg-theme-success-subtle text-theme-success'
                                  : m.result === 'D'
                                  ? 'bg-theme-warning-subtle text-theme-warning'
                                  : 'bg-theme-danger-subtle text-theme-danger';
                              const hasStats =
                                m.shotsFor !== undefined ||
                                m.shotsOnTargetFor !== undefined ||
                                m.possessionPct !== undefined;

                              return (
                                <div
                                  key={m.id}
                                  role={linkedFixture ? 'button' : undefined}
                                  tabIndex={linkedFixture ? 0 : undefined}
                                  onClick={() => linkedFixture && onSelectDetail(linkedFixture)}
                                  onKeyDown={(e) => {
                                    if (linkedFixture && (e.key === 'Enter' || e.key === ' ')) {
                                      e.preventDefault();
                                      onSelectDetail(linkedFixture);
                                    }
                                  }}
                                  className={`px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs tabular-nums ${
                                    linkedFixture
                                      ? 'cursor-pointer hover:bg-theme-card-elevated transition-colors'
                                      : ''
                                  }`}
                                >
                                  <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                    <span
                                      className={`w-5 h-5 mt-0.5 rounded-md text-2xs font-bold flex items-center justify-center shrink-0 ${resCls}`}
                                    >
                                      {m.result}
                                    </span>

                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5 flex-wrap text-sm">
                                        <span className="text-2xs font-semibold text-theme-dim uppercase">
                                          {m.isHome ? 'HOME' : 'AWAY'}
                                        </span>
                                        <span className="text-theme-dim text-xs">vs</span>
                                        <TeamName
                                          name={m.opponent}
                                          leagueCode={m.leagueCode}
                                          leagueName={m.competition}
                                          disabled={Boolean(linkedFixture)}
                                          className="font-semibold text-theme-main truncate"
                                        />
                                        {m.opponentElo && (
                                          <span className="text-2xs text-theme-dim">
                                            Elo {m.opponentElo}
                                          </span>
                                        )}
                                      </div>

                                      <div className="text-2xs text-theme-dim mt-0.5 flex items-center gap-1.5 flex-wrap">
                                        <span>{m.date}</span>
                                        <span aria-hidden="true">·</span>
                                        <span className="truncate">{m.competition}</span>
                                        {hasStats && (
                                          <>
                                            <span aria-hidden="true">·</span>
                                            <span className="text-theme-sub">
                                              {m.shotsFor !== undefined
                                                ? `Shots ${m.shotsFor}:${m.shotsAgainst}`
                                                : ''}
                                              {m.shotsOnTargetFor !== undefined
                                                ? `${m.shotsFor !== undefined ? ' · ' : ''}SoT ${m.shotsOnTargetFor}:${m.shotsOnTargetAgainst}`
                                                : ''}
                                              {m.possessionPct !== undefined
                                                ? `${
                                                    m.shotsFor !== undefined || m.shotsOnTargetFor !== undefined
                                                      ? ' · '
                                                      : ''
                                                  }Poss ${m.possessionPct}%`
                                                : ''}
                                            </span>
                                          </>
                                        )}
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                                    {m.prediction && (
                                      <div className="text-right">
                                        <span className="text-2xs font-medium text-theme-sub">
                                          {m.prediction.tipName}
                                        </span>
                                        {m.prediction.outcomeState && m.prediction.outcomeState !== 'VOID' && (
                                          <span
                                            className={`ml-1.5 text-2xs font-bold ${
                                              m.prediction.outcomeState === 'WON'
                                                ? 'text-theme-success'
                                                : 'text-theme-danger'
                                            }`}
                                          >
                                            {m.prediction.outcomeState === 'WON' ? 'Hit' : 'Miss'}
                                          </span>
                                        )}
                                      </div>
                                    )}

                                    <div className="text-right">
                                      <span className="text-sm font-bold text-theme-main">
                                        {m.homeScore}–{m.awayScore}
                                      </span>
                                      {m.htHomeScore !== undefined && m.htAwayScore !== undefined && (
                                        <span className="block text-2xs text-theme-dim">
                                          HT {m.htHomeScore}–{m.htAwayScore}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          <PaginationBar
                            embedded
                            currentPage={safeMatchesPage}
                            totalPages={totalResultPages}
                            totalItems={filteredRecentMatches.length}
                            startIndex={(safeMatchesPage - 1) * matchesPageSize + 1}
                            endIndex={Math.min(
                              safeMatchesPage * matchesPageSize,
                              filteredRecentMatches.length
                            )}
                            pageSize={matchesPageSize}
                            pageSizeOptions={[10, 15, 30, 50]}
                            onPageChange={setMatchesPage}
                            onPageSizeChange={(sz) => {
                              setMatchesPageSize(sz);
                              setMatchesPage(1);
                            }}
                            itemLabel="matches"
                          />
                        </>
                      )}
                    </Card>
                  )}
                </div>
              )}

              {/* ============================================================ */}
              {/* TAB 3: STATS & SPLITS                                        */}
              {/* ============================================================ */}
              {activeTab === 'SPLITS' && (
                <div className="space-y-4">
                  {/* Comprehensive Home / Away Split Card */}
                  <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                    <div className="px-3.5 py-2.5 border-b border-theme-subdued flex items-center justify-between">
                      <SectionHeader
                        title="Full Goal & Market Tendency Matrix"
                        icon={<BarChart3 className="w-4 h-4 text-theme-primary" />}
                        size="sm"
                      />
                      <span className="text-2xs text-theme-dim tabular-nums">
                        Sample: {profile.splits.overall.matchesPlayed} matches
                      </span>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-xs tabular-nums border-collapse">
                        <thead>
                          <tr className="bg-theme-subtle/40 text-2xs font-semibold text-theme-dim border-b border-theme-subdued">
                            <th className="py-2.5 pl-3.5 pr-2 text-left">Metric</th>
                            <th className="py-2.5 px-2.5 text-right">Overall</th>
                            <th className="py-2.5 px-2.5 text-right text-theme-primary">Home</th>
                            <th className="py-2.5 pl-2.5 pr-3.5 text-right text-theme-info">Away</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--border-subdued)]">
                          {[
                            {
                              label: 'Matches Played',
                              o: String(profile.splits.overall.matchesPlayed),
                              h: String(profile.splits.home.matchesPlayed),
                              a: String(profile.splits.away.matchesPlayed),
                            },
                            {
                              label: 'Record (W-D-L)',
                              o: `${profile.splits.overall.wins}-${profile.splits.overall.draws}-${profile.splits.overall.losses}`,
                              h: `${profile.splits.home.wins}-${profile.splits.home.draws}-${profile.splits.home.losses}`,
                              a: `${profile.splits.away.wins}-${profile.splits.away.draws}-${profile.splits.away.losses}`,
                            },
                            {
                              label: 'Win / Draw / Loss %',
                              o: `${profile.splits.overall.winRatePct}% / ${profile.splits.overall.drawRatePct}% / ${profile.splits.overall.lossRatePct}%`,
                              h: `${profile.splits.home.winRatePct}% / ${profile.splits.home.drawRatePct}% / ${profile.splits.home.lossRatePct}%`,
                              a: `${profile.splits.away.winRatePct}% / ${profile.splits.away.drawRatePct}% / ${profile.splits.away.lossRatePct}%`,
                            },
                            {
                              label: 'Points Per Game',
                              o: profile.splits.overall.ppg.toFixed(2),
                              h: profile.splits.home.ppg.toFixed(2),
                              a: profile.splits.away.ppg.toFixed(2),
                            },
                            {
                              label: 'Goals Scored (Total / Avg)',
                              o: `${profile.splits.overall.goalsFor} (${profile.splits.overall.avgGoalsFor.toFixed(2)})`,
                              h: `${profile.splits.home.goalsFor} (${profile.splits.home.avgGoalsFor.toFixed(2)})`,
                              a: `${profile.splits.away.goalsFor} (${profile.splits.away.avgGoalsFor.toFixed(2)})`,
                            },
                            {
                              label: 'Goals Conceded (Total / Avg)',
                              o: `${profile.splits.overall.goalsAgainst} (${profile.splits.overall.avgGoalsAgainst.toFixed(2)})`,
                              h: `${profile.splits.home.goalsAgainst} (${profile.splits.home.avgGoalsAgainst.toFixed(2)})`,
                              a: `${profile.splits.away.goalsAgainst} (${profile.splits.away.avgGoalsAgainst.toFixed(2)})`,
                            },
                            {
                              label: 'Goal Difference',
                              o: formatSigned(profile.splits.overall.goalDiff),
                              h: formatSigned(profile.splits.home.goalDiff),
                              a: formatSigned(profile.splits.away.goalDiff),
                            },
                            {
                              label: 'Clean Sheets %',
                              o: formatPct(profile.splits.overall.cleanSheetPct),
                              h: formatPct(profile.splits.home.cleanSheetPct),
                              a: formatPct(profile.splits.away.cleanSheetPct),
                            },
                            {
                              label: 'Failed to Score %',
                              o: formatPct(profile.splits.overall.failedToScorePct),
                              h: formatPct(profile.splits.home.failedToScorePct),
                              a: formatPct(profile.splits.away.failedToScorePct),
                            },
                            {
                              label: 'BTTS Yes %',
                              o: formatPct(profile.splits.overall.bttsPct),
                              h: formatPct(profile.splits.home.bttsPct),
                              a: formatPct(profile.splits.away.bttsPct),
                            },
                            {
                              label: 'Over 1.5 Goals %',
                              o: formatPct(profile.splits.overall.over15Pct),
                              h: formatPct(profile.splits.home.over15Pct),
                              a: formatPct(profile.splits.away.over15Pct),
                            },
                            {
                              label: 'Over 2.5 Goals %',
                              o: formatPct(profile.splits.overall.over25Pct),
                              h: formatPct(profile.splits.home.over25Pct),
                              a: formatPct(profile.splits.away.over25Pct),
                            },
                            {
                              label: 'Over 3.5 Goals %',
                              o: formatPct(profile.splits.overall.over35Pct),
                              h: formatPct(profile.splits.home.over35Pct),
                              a: formatPct(profile.splits.away.over35Pct),
                            },
                          ].map((row) => (
                            <tr key={row.label} className="hover:bg-theme-subtle/30">
                              <td className="py-2 pl-3.5 pr-2 font-medium text-theme-sub whitespace-nowrap">
                                {row.label}
                              </td>
                              <td className="py-2 px-2.5 text-right font-semibold text-theme-main whitespace-nowrap">
                                {row.o}
                              </td>
                              <td className="py-2 px-2.5 text-right text-theme-main whitespace-nowrap">
                                {row.h}
                              </td>
                              <td className="py-2 pl-2.5 pr-3.5 text-right text-theme-main whitespace-nowrap">
                                {row.a}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </Card>

                  {/* Strength Indices & Shot / Dominance Telemetry */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <Card surface="default" padding="md" radius="2xl" className="space-y-3 tabular-nums">
                      <SectionHeader
                        title="Engine Strength Indices"
                        icon={<TrendingUp className="w-4 h-4 text-theme-primary" />}
                        size="sm"
                      />
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            Overall Attack
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {profile.attackStrength.toFixed(2)}x
                          </div>
                          {profile.homeAttackStrength !== undefined && (
                            <div className="text-2xs text-theme-sub mt-0.5">
                              Home {profile.homeAttackStrength.toFixed(2)} · Away{' '}
                              {profile.awayAttackStrength?.toFixed(2) ?? '—'}
                            </div>
                          )}
                        </div>
                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            Overall Defense
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {profile.defenseStrength.toFixed(2)}x
                          </div>
                          {profile.homeDefenseStrength !== undefined && (
                            <div className="text-2xs text-theme-sub mt-0.5">
                              Home {profile.homeDefenseStrength.toFixed(2)} · Away{' '}
                              {profile.awayDefenseStrength?.toFixed(2) ?? '—'}
                            </div>
                          )}
                        </div>
                      </div>
                      <p className="text-xs text-theme-sub">
                        Values above <strong className="text-theme-main">1.00x</strong> attack indicate stronger-than-average scoring output; values below <strong className="text-theme-main">1.00x</strong> defense indicate tighter-than-average concession.
                      </p>
                    </Card>

                    <Card surface="default" padding="md" radius="2xl" className="space-y-3 tabular-nums">
                      <SectionHeader
                        title="Shot & Dominance Averages"
                        icon={<Target className="w-4 h-4 text-theme-primary" />}
                        size="sm"
                      />
                      {profile.splits.overall.statsSampleCount > 0 ? (
                        <div className="grid grid-cols-2 gap-2.5">
                          {profile.splits.overall.avgShotsFor !== undefined && (
                            <div className="p-3 rounded-xl bg-theme-subtle">
                              <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                                Total Shots / Match
                              </div>
                              <div className="text-lg font-bold text-theme-main mt-0.5">
                                {profile.splits.overall.avgShotsFor.toFixed(1)}{' '}
                                <span className="text-xs font-normal text-theme-sub">
                                  vs {profile.splits.overall.avgShotsAgainst?.toFixed(1) ?? '—'}
                                </span>
                              </div>
                            </div>
                          )}
                          {profile.splits.overall.avgShotsOnTargetFor !== undefined && (
                            <div className="p-3 rounded-xl bg-theme-subtle">
                              <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                                Shots on Target
                              </div>
                              <div className="text-lg font-bold text-theme-main mt-0.5">
                                {profile.splits.overall.avgShotsOnTargetFor.toFixed(1)}{' '}
                                <span className="text-xs font-normal text-theme-sub">
                                  vs {profile.splits.overall.avgShotsOnTargetAgainst?.toFixed(1) ?? '—'}
                                </span>
                              </div>
                            </div>
                          )}
                          {profile.splits.overall.avgCornersFor !== undefined && (
                            <div className="p-3 rounded-xl bg-theme-subtle">
                              <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                                Corners / Match
                              </div>
                              <div className="text-lg font-bold text-theme-main mt-0.5">
                                {profile.splits.overall.avgCornersFor.toFixed(1)}{' '}
                                <span className="text-xs font-normal text-theme-sub">
                                  vs {profile.splits.overall.avgCornersAgainst?.toFixed(1) ?? '—'}
                                </span>
                              </div>
                            </div>
                          )}
                          {profile.splits.overall.avgPossessionPct !== undefined && (
                            <div className="p-3 rounded-xl bg-theme-subtle">
                              <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                                Avg Possession
                              </div>
                              <div className="text-lg font-bold text-theme-main mt-0.5">
                                {profile.splits.overall.avgPossessionPct.toFixed(1)}%
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="py-5 text-xs text-theme-sub">
                          Detailed shot and possession stats are not yet synced for {profile.teamName}&apos;s recent matches.
                        </div>
                      )}
                    </Card>
                  </div>

                  {/* Competition Breakdown */}
                  {profile.competitionsBreakdown.length > 0 && (
                    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-theme-subdued">
                        <SectionHeader title="Breakdown by Competition" size="sm" />
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs tabular-nums border-collapse">
                          <thead>
                            <tr className="bg-theme-subtle/40 text-2xs font-semibold text-theme-dim border-b border-theme-subdued">
                              <th className="py-2 pl-3.5 pr-2 text-left">Competition</th>
                              <th className="py-2 px-2 text-right">MP</th>
                              <th className="py-2 px-2 text-right">W</th>
                              <th className="py-2 px-2 text-right">D</th>
                              <th className="py-2 px-2 text-right">L</th>
                              <th className="py-2 px-2 text-right">GF:GA</th>
                              <th className="py-2 pl-2 pr-3.5 text-right">PPG</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--border-subdued)]">
                            {profile.competitionsBreakdown.map((c) => (
                              <tr key={c.leagueName} className="hover:bg-theme-subtle/30">
                                <td className="py-2 pl-3.5 pr-2 font-medium text-theme-main">
                                  {c.leagueName}
                                </td>
                                <td className="py-2 px-2 text-right text-theme-sub">{c.matchesPlayed}</td>
                                <td className="py-2 px-2 text-right text-theme-success font-semibold">{c.wins}</td>
                                <td className="py-2 px-2 text-right text-theme-sub">{c.draws}</td>
                                <td className="py-2 px-2 text-right text-theme-danger font-semibold">{c.losses}</td>
                                <td className="py-2 px-2 text-right text-theme-main">
                                  {c.goalsFor}:{c.goalsAgainst}
                                </td>
                                <td className="py-2 pl-2 pr-3.5 text-right font-bold text-theme-primary">
                                  {c.ppg.toFixed(2)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </Card>
                  )}
                </div>
              )}

              {/* ============================================================ */}
              {/* TAB 4: STANDINGS & MODEL                                     */}
              {/* ============================================================ */}
              {activeTab === 'STANDINGS' && (
                <div className="space-y-4">
                  {/* Active Value Edges */}
                  {profile.modelTrackRecord.activeValueEdges.length > 0 && (
                    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
                      <div className="px-3.5 py-2.5 border-b border-theme-subdued flex items-center justify-between">
                        <SectionHeader
                          title="Active Melbet Value Edges"
                          icon={<TrendingUp className="w-4 h-4 text-theme-success" />}
                          size="sm"
                        />
                        <span className="text-2xs text-theme-dim tabular-nums">
                          {profile.modelTrackRecord.activeValueEdges.length} pending
                        </span>
                      </div>
                      <div className="divide-y divide-[var(--border-subdued)]">
                        {profile.modelTrackRecord.activeValueEdges.map((edge) => (
                          <div
                            key={edge.id}
                            className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs tabular-nums"
                          >
                            <div className="min-w-0">
                              <div className="font-semibold text-theme-main flex items-center gap-1.5 flex-wrap">
                                <span>{edge.isHome ? 'vs' : '@'}</span>
                                <TeamName name={edge.opponent} className="text-theme-main" />
                                <span className="text-2xs text-theme-dim font-normal">
                                  · {edge.matchDate} {edge.kickOffTime}
                                </span>
                              </div>
                              <div className="text-theme-model-pick font-semibold mt-0.5">
                                {edge.marketName} · {(edge.modelProb * 100).toFixed(1)}% model
                              </div>
                            </div>
                            <div className="flex items-center gap-2.5 shrink-0">
                              <Badge variant="success" size="xs">
                                {edge.tier} +{(edge.evEdge * 100).toFixed(1)}% EV
                              </Badge>
                              <span className="font-bold text-theme-primary">
                                @{edge.melbetOdds.toFixed(2)}
                              </span>
                              <span className="text-2xs text-theme-dim">
                                (Fair @{edge.fairOdds.toFixed(2)})
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </Card>
                  )}

                  {/* Engine Prediction Track Record */}
                  <Card surface="default" padding="md" radius="2xl" className="space-y-3 tabular-nums">
                    <div className="flex items-center justify-between gap-2">
                      <SectionHeader
                        title={`Prediction Track Record (${profile.teamName})`}
                        icon={<TrendingDown className="w-4 h-4 text-theme-primary" />}
                        size="sm"
                      />
                      {profile.modelTrackRecord.userBetCount > 0 && (
                        <span className="text-2xs font-semibold text-theme-primary">
                          {profile.modelTrackRecord.userBetCount} user bet slip
                          {profile.modelTrackRecord.userBetCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>

                    {profile.modelTrackRecord.settledCount > 0 ? (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            Primary Pick Hit
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {formatPct(profile.modelTrackRecord.primaryHitRatePct)}
                          </div>
                          <div className="text-2xs text-theme-sub">
                            {profile.modelTrackRecord.wonCount}W – {profile.modelTrackRecord.lostCount}L
                          </div>
                        </div>

                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            Home Pick Record
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {profile.modelTrackRecord.homePickSettled > 0
                              ? formatPct(
                                  (profile.modelTrackRecord.homePickWon /
                                    profile.modelTrackRecord.homePickSettled) *
                                    100
                                )
                              : '—'}
                          </div>
                          <div className="text-2xs text-theme-sub">
                            {profile.modelTrackRecord.homePickWon}/{profile.modelTrackRecord.homePickSettled} won
                          </div>
                        </div>

                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            Over 2.5 (55%+)
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {profile.modelTrackRecord.ou25Settled > 0
                              ? formatPct(
                                  (profile.modelTrackRecord.ou25Won /
                                    profile.modelTrackRecord.ou25Settled) *
                                    100
                                )
                              : '—'}
                          </div>
                          <div className="text-2xs text-theme-sub">
                            {profile.modelTrackRecord.ou25Won}/{profile.modelTrackRecord.ou25Settled} hit
                          </div>
                        </div>

                        <div className="p-3 rounded-xl bg-theme-subtle">
                          <div className="text-2xs uppercase tracking-[0.06em] text-theme-dim">
                            BTTS Yes (55%+)
                          </div>
                          <div className="text-lg font-bold text-theme-main mt-0.5">
                            {profile.modelTrackRecord.bttsSettled > 0
                              ? formatPct(
                                  (profile.modelTrackRecord.bttsWon /
                                    profile.modelTrackRecord.bttsSettled) *
                                    100
                                )
                              : '—'}
                          </div>
                          <div className="text-2xs text-theme-sub">
                            {profile.modelTrackRecord.bttsWon}/{profile.modelTrackRecord.bttsSettled} hit
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="text-xs text-theme-sub">
                        No settled engine predictions recorded yet for {profile.teamName} ({profile.modelTrackRecord.totalTracked} upcoming/active).
                      </div>
                    )}
                  </Card>

                  {/* Standings Appearances */}
                  {profile.standings.length === 0 ? (
                    <EmptyState
                      icon={<Trophy className="w-5 h-5" />}
                      title="No League Standings Synced"
                      description="No active league table contains this club right now."
                      minHeight="min-h-[10rem]"
                    />
                  ) : (
                    <div className="space-y-3">
                      {profile.standings.map((app) => (
                        <StandingAppearanceCard
                          key={`${app.leagueCode}-${app.groupName || 'main'}`}
                          appearance={app}
                          highlightTeamName={profile.teamName}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
};
