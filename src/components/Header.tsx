import React, { useState, useEffect, useMemo, useRef, useCallback, useDeferredValue } from 'react';
import { Settings, Search, X, CornerDownLeft, Loader2, User as UserIcon } from 'lucide-react';
import { AppLogo, TeamAvatar } from './ui/index.js';
import { PWAInstallButton } from './PWAInstallButton.js';
import { Fixture, TeamSuggestionDTO, cleanFixtureId } from '../core/types.js';
import { LiveScore } from '../providers/types.js';
import { EngineService } from '../services/engineService.js';
import { ACCOUNT_MANAGEMENT_ENABLED } from '../core/accessConfig.js';
import { useTeamProfile } from '../core/teamProfileContext.js';

interface HeaderProps {
  activeTab: 'FIXTURES' | 'ACCAS' | 'STANDINGS' | 'HISTORY' | 'BETS';
  onOpenSettings: () => void;
  authUser?: {
    name: string;
    email: string;
    role?: string | null;
  } | null;
  onOpenAccount?: () => void;
  searchQuery?: string;
  setSearchQuery?: (s: string) => void;
  fixtures?: Fixture[];
  liveFixtures?: Fixture[];
  liveScores?: LiveScore[];
  isLoadDataEnabled?: boolean;
  onSelectTeamSuggestion?: (team: TeamSuggestionDTO) => void;
}

function renderHighlightedTeamName(name: string, query: string): React.ReactNode {
  const cleanQuery = query.trim();
  if (!cleanQuery) return name;
  const lowerName = name.toLowerCase();
  const lowerQuery = cleanQuery.toLowerCase();
  const matchIdx = lowerName.indexOf(lowerQuery);
  if (matchIdx === -1) return name;

  const before = name.slice(0, matchIdx);
  const matched = name.slice(matchIdx, matchIdx + cleanQuery.length);
  const after = name.slice(matchIdx + cleanQuery.length);

  return (
    <>
      {before}
      <mark className="bg-transparent text-theme-primary font-bold">{matched}</mark>
      {after}
    </>
  );
}

const RECENT_SEARCHES_KEY = 'apexprime.recentSearches';
const MAX_RECENT_SEARCHES = 5;

function loadRecentSearches(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCHES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string').slice(0, MAX_RECENT_SEARCHES) : [];
  } catch {
    return [];
  }
}

function storeRecentSearches(next: string[]): void {
  try {
    window.localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next.slice(0, MAX_RECENT_SEARCHES)));
  } catch {
    // Storage unavailable: recent searches are best-effort only.
  }
}

function computeLocalTeamRank(teamNameLower: string, queryLower: string): number {
  if (!queryLower) return 0;
  if (teamNameLower === queryLower) return 1000;
  if (teamNameLower.startsWith(queryLower)) return 500;
  const words = teamNameLower.split(/[\s\-/.]+/);
  if (words.some((w) => w.startsWith(queryLower))) return 320;
  if (teamNameLower.includes(queryLower)) return 140;
  return 0;
}

const TAB_TITLES: Record<HeaderProps['activeTab'], string> = {
  FIXTURES: 'Today',
  ACCAS: 'Tips',
  STANDINGS: 'Table',
  HISTORY: 'History',
  BETS: 'Bets',
};

export const Header: React.FC<HeaderProps> = React.memo(({
  activeTab,
  onOpenSettings,
  authUser,
  onOpenAccount,
  searchQuery = '',
  setSearchQuery,
  fixtures = [],
  liveFixtures = [],
  liveScores = [],
  isLoadDataEnabled = true,
  onSelectTeamSuggestion,
}) => {
  const { openTeamProfile } = useTeamProfile();
  const [isOpen, setIsOpen] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => loadRecentSearches());
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [serverSuggestions, setServerSuggestions] = useState<{
    query: string;
    teams: TeamSuggestionDTO[];
  }>({ query: '', teams: [] });
  const [isFetchingSuggestions, setIsFetchingSuggestions] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [draftQuery, setDraftQuery] = useState<string>(searchQuery);
  const lastEmittedQueryRef = useRef<string>(searchQuery);
  const emitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (searchQuery !== lastEmittedQueryRef.current) {
      if (emitTimerRef.current) {
        clearTimeout(emitTimerRef.current);
        emitTimerRef.current = null;
      }
      lastEmittedQueryRef.current = searchQuery;
      setDraftQuery(searchQuery);
    }
  }, [searchQuery]);

  useEffect(() => {
    return () => {
      if (emitTimerRef.current) {
        clearTimeout(emitTimerRef.current);
        emitTimerRef.current = null;
      }
    };
  }, []);

  const emitQueryImmediate = useCallback(
    (val: string) => {
      if (emitTimerRef.current) {
        clearTimeout(emitTimerRef.current);
        emitTimerRef.current = null;
      }
      lastEmittedQueryRef.current = val;
      setSearchQuery?.(val);
    },
    [setSearchQuery]
  );

  const emitQueryDebounced = useCallback(
    (val: string) => {
      if (emitTimerRef.current) {
        clearTimeout(emitTimerRef.current);
      }
      emitTimerRef.current = setTimeout(() => {
        emitTimerRef.current = null;
        lastEmittedQueryRef.current = val;
        setSearchQuery?.(val);
      }, 180);
    },
    [setSearchQuery]
  );

  const trimmedQuery = draftQuery.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();
  const deferredNormalizedQuery = useDeferredValue(normalizedQuery);

  // Instant 0ms local team suggestions computed from already-loaded fixtures & live scores
  const localSuggestions = useMemo<TeamSuggestionDTO[]>(() => {
    if (!isOpen || deferredNormalizedQuery.length < 1) return [];

    const normTeam = (name?: string) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const liveMap = new Map<string, LiveScore>();
    const liveByPair = new Map<string, LiveScore>();
    for (const ls of liveScores) {
      if (ls.fixtureId) {
        liveMap.set(ls.fixtureId, ls);
        liveMap.set(cleanFixtureId(ls.fixtureId), ls);
      }
      const h = normTeam(ls.homeTeam);
      const a = normTeam(ls.awayTeam);
      if (h && a && !liveByPair.has(`${h}__${a}`)) {
        liveByPair.set(`${h}__${a}`, ls);
      }
    }

    interface LocalAcc extends TeamSuggestionDTO {
      _score: number;
      _pop: number;
    }

    const byKey = new Map<string, LocalAcc>();
    const combined = [...liveFixtures, ...fixtures];
    const seenFixtureIds = new Set<string>();

    for (const f of combined) {
      if (!f) continue;
      const cid = cleanFixtureId(f.id) || f.id;
      if (cid && seenFixtureIds.has(cid)) continue;
      if (cid) seenFixtureIds.add(cid);

      const pairKey = `${normTeam(f.homeTeam)}__${normTeam(f.awayTeam)}`;
      const ls = liveMap.get(f.id) || liveMap.get(cid) || liveByPair.get(pairKey);
      const isLive = Boolean(
        f.status === 'LIVE' || (ls && ls.status !== 'FINISHED')
      );
      const effectiveStatus: Fixture['status'] = ls
        ? ls.status === 'FINISHED'
          ? 'FINISHED'
          : 'LIVE'
        : f.status;

      const pop = f.popularityScore || 0;
      const sides: Array<{ name: string; badge?: string; opponent: string; isHome: boolean }> = [
        { name: f.homeTeam, badge: f.homeBadge, opponent: f.awayTeam, isHome: true },
        { name: f.awayTeam, badge: f.awayBadge, opponent: f.homeTeam, isHome: false },
      ];

      for (const side of sides) {
        const cleanName = (side.name || '').trim();
        if (!cleanName) continue;
        const lower = cleanName.toLowerCase();
        const textRank = computeLocalTeamRank(lower, deferredNormalizedQuery);
        if (textRank === 0) continue;

        const matchScore = textRank + (isLive ? 140 : 0) + Math.min(90, Math.round(pop / 10));
        const nextMatchCandidate = {
          fixtureId: f.id,
          opponent: side.opponent,
          isHome: side.isHome,
          leagueName: f.leagueName || f.league || '',
          matchDate: f.matchDate,
          kickOffTime: ls
            ? ls.status === 'FINISHED'
              ? 'FT'
              : ls.minute
              ? `${ls.minute}'`
              : 'Live'
            : f.kickOffTime,
          status: effectiveStatus,
          score: ls ? { home: ls.homeScore, away: ls.awayScore } : f.score,
          minute: ls?.minute ?? f.minute,
        };

        const existing = byKey.get(lower);
        if (!existing) {
          byKey.set(lower, {
            name: cleanName,
            badge: side.badge || undefined,
            leagueCode: f.league,
            leagueName: f.leagueName || f.league,
            matchCount: 1,
            liveCount: isLive ? 1 : 0,
            upcomingCount: isLive ? 0 : 1,
            historyCount: 0,
            nextMatch: nextMatchCandidate,
            _score: matchScore,
            _pop: pop,
          });
        } else {
          existing.matchCount += 1;
          if (isLive) existing.liveCount = (existing.liveCount || 0) + 1;
          else existing.upcomingCount = (existing.upcomingCount || 0) + 1;
          if (!existing.badge && side.badge) existing.badge = side.badge;
          if (pop > existing._pop) {
            existing._pop = pop;
            existing.leagueCode = f.league;
            existing.leagueName = f.leagueName || f.league;
          }
          if (matchScore > existing._score) {
            existing._score = matchScore;
          }
          if (isLive && existing.nextMatch?.status !== 'LIVE') {
            existing.nextMatch = nextMatchCandidate;
          }
        }
      }
    }

    return Array.from(byKey.values())
      .sort((a, b) => {
        if (b._score !== a._score) return b._score - a._score;
        if ((b.liveCount || 0) !== (a.liveCount || 0)) return (b.liveCount || 0) - (a.liveCount || 0);
        if (b.matchCount !== a.matchCount) return b.matchCount - a.matchCount;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 8)
      .map(({ _score, _pop, ...rest }) => rest);
  }, [isOpen, deferredNormalizedQuery, fixtures, liveFixtures, liveScores]);

  // Debounced server-wide auto-suggest across ALL dates, leagues, and historical teams
  useEffect(() => {
    if (!isOpen || normalizedQuery.length < 1 || !isLoadDataEnabled) {
      setIsFetchingSuggestions(false);
      if (normalizedQuery.length < 1) {
        setServerSuggestions({ query: '', teams: [] });
      }
      return;
    }

    const controller = new AbortController();
    setIsFetchingSuggestions(true);

    const timer = setTimeout(async () => {
      try {
        const res = await EngineService.suggestTeams(trimmedQuery, 8, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted && res.success) {
          setServerSuggestions({
            query: normalizedQuery,
            teams: res.teams || [],
          });
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsFetchingSuggestions(false);
        }
      }
    }, 110);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isOpen, normalizedQuery, trimmedQuery, isLoadDataEnabled]);

  // Merge server results (when fresh for current query) with instant local results
  const suggestions = useMemo<TeamSuggestionDTO[]>(() => {
    if (normalizedQuery.length < 1) return [];
    const hasFreshServer =
      isLoadDataEnabled && serverSuggestions.query === normalizedQuery;

    if (!hasFreshServer) {
      return localSuggestions;
    }

    const merged: TeamSuggestionDTO[] = [...serverSuggestions.teams];
    const seen = new Set(merged.map((t) => t.name.trim().toLowerCase()));
    for (const local of localSuggestions) {
      const key = local.name.trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(local);
      }
    }
    return merged.slice(0, 8);
  }, [normalizedQuery, isLoadDataEnabled, serverSuggestions, localSuggestions]);

  // Keep highlightedIndex valid when suggestions update
  useEffect(() => {
    if (!isOpen) {
      setHighlightedIndex(-1);
      return;
    }
    setHighlightedIndex((prev) => {
      if (suggestions.length === 0) return -1;
      if (prev >= suggestions.length) return 0;
      return prev;
    });
  }, [isOpen, suggestions.length]);

  // Scroll highlighted option into view on keyboard navigation
  useEffect(() => {
    if (isOpen && highlightedIndex >= 0 && optionRefs.current[highlightedIndex]) {
      optionRefs.current[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, highlightedIndex]);

  // Dismiss dropdown on outside click/tap or when preview window blurs/hides
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleWindowBlur = () => {
      setIsOpen(false);
    };
    const handleVisibilityChange = () => {
      if (document.hidden) {
        setIsOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isOpen]);

  const recordRecentSearch = useCallback((name: string) => {
    const clean = name.trim();
    if (!clean) return;
    setRecentSearches((prev) => {
      const next = [clean, ...prev.filter((v) => v.toLowerCase() !== clean.toLowerCase())];
      storeRecentSearches(next);
      return next.slice(0, MAX_RECENT_SEARCHES);
    });
  }, []);

  const handleSelectTeam = useCallback(
    (team: TeamSuggestionDTO) => {
      setIsOpen(false);
      setHighlightedIndex(-1);
      recordRecentSearch(team.name);
      if (emitTimerRef.current) {
        clearTimeout(emitTimerRef.current);
        emitTimerRef.current = null;
      }
      const cleanName = team.name.trim();
      setDraftQuery(cleanName);
      lastEmittedQueryRef.current = cleanName;
      if (onSelectTeamSuggestion) {
        onSelectTeamSuggestion(team);
      } else {
        setSearchQuery?.(team.name);
      }
      inputRef.current?.blur();
    },
    [onSelectTeamSuggestion, setSearchQuery, recordRecentSearch]
  );

  const handleSelectRecent = useCallback(
    (name: string) => {
      setIsOpen(false);
      setHighlightedIndex(-1);
      recordRecentSearch(name);
      setDraftQuery(name);
      lastEmittedQueryRef.current = name;
      setSearchQuery?.(name);
      inputRef.current?.blur();
    },
    [recordRecentSearch, setSearchQuery]
  );

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextValue = e.target.value;
    setDraftQuery(nextValue);
    emitQueryDebounced(nextValue);
    if (nextValue.trim().length >= 1) {
      setIsOpen(true);
      setHighlightedIndex(-1);
    } else {
      setIsOpen(false);
      setHighlightedIndex(-1);
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (!isOpen && trimmedQuery.length >= 1) {
        e.preventDefault();
        setIsOpen(true);
        setHighlightedIndex(suggestions.length > 0 ? 0 : -1);
        return;
      }
      if (isOpen && suggestions.length > 0) {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % suggestions.length);
      }
    } else if (e.key === 'ArrowUp') {
      if (isOpen && suggestions.length > 0) {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
      }
    } else if (e.key === 'Enter') {
      if (isOpen && highlightedIndex >= 0 && suggestions[highlightedIndex]) {
        e.preventDefault();
        handleSelectTeam(suggestions[highlightedIndex]);
      } else {
        emitQueryImmediate(draftQuery);
        recordRecentSearch(draftQuery);
        setIsOpen(false);
      }
    } else if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        setIsOpen(false);
        setHighlightedIndex(-1);
      }
    }
  };

  const handleClear = () => {
    setDraftQuery('');
    emitQueryImmediate('');
    setIsOpen(false);
    setHighlightedIndex(-1);
    inputRef.current?.focus();
  };

  const showDropdown = isOpen && (trimmedQuery.length >= 1 || recentSearches.length > 0);
  const activeOptionId =
    showDropdown && highlightedIndex >= 0 && suggestions[highlightedIndex]
      ? `team-search-option-${highlightedIndex}`
      : undefined;

  return (
    <header className="sticky top-0 z-40 h-[3.25rem] bg-theme-glass border-b border-theme-subdued transition-colors font-sans">
      <div className="w-full max-w-7xl h-full mx-auto px-3 sm:px-5 flex items-center justify-between gap-3">
        {/* Zone 1: Brand Title */}
        <div className="flex items-center gap-2.5 min-w-0 shrink-0">
          <AppLogo size={28} title="Apex predictions" />
          <span className="font-semibold text-base tracking-[-0.02em] text-theme-main whitespace-nowrap truncate">
            {TAB_TITLES[activeTab]}
          </span>
        </div>

        {/* Zone 2: Search Input + Auto-Suggest Team Dropdown */}
        <div ref={containerRef} className="relative flex-1 max-w-[16.25rem] sm:max-w-[22.5rem] mx-1 sm:mx-3">
          <div className="relative flex items-center">
            <Search className="absolute left-3 w-3.5 h-3.5 text-theme-dim pointer-events-none" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={showDropdown}
              aria-controls="team-search-suggestions-listbox"
              aria-activedescendant={activeOptionId}
              aria-label="Search teams"
              placeholder="Search team (e.g. Arsenal)..."
              value={draftQuery}
              onChange={handleInputChange}
              onKeyDown={handleInputKeyDown}
              onFocus={() => {
                if (trimmedQuery.length >= 1 || recentSearches.length > 0) {
                  setIsOpen(true);
                }
              }}
              className="w-full h-11 pl-9 pr-11 bg-theme-card border border-theme-subdued rounded-xl text-base text-theme-main placeholder:text-theme-dim focus:outline-none focus:ring-1 focus:ring-theme-accent focus:border-theme-accent transition-colors"
            />
            {draftQuery && draftQuery.length > 0 && (
              <button
                type="button"
                onClick={handleClear}
                className="absolute right-0 top-1/2 -translate-y-1/2 w-11 h-11 rounded-xl text-theme-dim hover:text-theme-main flex items-center justify-center cursor-pointer"
                title="Clear search"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {showDropdown && (
            <div
              id="team-search-suggestions-listbox"
              role="listbox"
              aria-label="Suggested teams"
              className="fixed left-2.5 right-2.5 top-[3.5rem] sm:absolute sm:left-0 sm:right-0 sm:top-full sm:mt-1.5 sm:min-w-[22.5rem] z-50 rounded-2xl bg-theme-popover border border-theme shadow-theme-md overflow-hidden"
            >
              {trimmedQuery.length === 0 ? (
                <div>
                  <div className="flex items-center justify-between px-3.5 py-2 bg-theme-card border-b border-theme-subdued text-xs font-medium text-theme-dim">
                    <span>Recent searches</span>
                    <button
                      type="button"
                      onClick={() => {
                        setRecentSearches([]);
                        storeRecentSearches([]);
                      }}
                      className="font-medium text-theme-sub hover:text-theme-primary cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                  <div className="max-h-[19rem] overflow-y-auto overscroll-contain divide-y divide-[var(--border-subdued)]">
                    {recentSearches.map((name) => (
                      <button
                        key={name}
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={() => handleSelectRecent(name)}
                        className="w-full min-h-11 px-3.5 py-2 flex items-center gap-2.5 text-left hover:bg-theme-subtle transition-colors cursor-pointer focus-visible:outline-none focus-visible:bg-theme-primary-subtle"
                      >
                        <Search className="w-3.5 h-3.5 text-theme-dim shrink-0" aria-hidden="true" />
                        <span className="text-sm font-medium text-theme-main truncate">{name}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
              {/* Compact Header Strip */}
              <div className="flex items-center justify-between px-3.5 py-2 bg-theme-card border-b border-theme-subdued text-xs font-medium text-theme-dim">
                <span>Team suggestions</span>
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  {isFetchingSuggestions && (
                    <Loader2 className="w-3 h-3 animate-spin text-theme-primary" aria-hidden="true" />
                  )}
                  <span>
                    {suggestions.length > 0
                      ? `${suggestions.length} ${suggestions.length === 1 ? 'team' : 'teams'}`
                      : isFetchingSuggestions
                      ? 'Searching'
                      : '0 results'}
                  </span>
                </span>
              </div>

              {/* Suggestion Items */}
              {suggestions.length > 0 ? (
                <div className="max-h-[19rem] overflow-y-auto overscroll-contain divide-y divide-[var(--border-subdued)]">
                  {suggestions.map((team, idx) => {
                    const isHighlighted = idx === highlightedIndex;
                    const nm = team.nextMatch;
                    const isLiveMatch = nm?.status === 'LIVE';
                    const activeMatchCount = (team.upcomingCount || 0) + (team.liveCount || 0);
                    const matchCountText =
                      activeMatchCount > 0
                        ? `${activeMatchCount} ${activeMatchCount === 1 ? 'match' : 'matches'}`
                        : team.historyCount
                        ? `${team.historyCount} past`
                        : null;

                    return (
                      <div
                        key={`${team.name.toLowerCase()}_${idx}`}
                        ref={(el) => {
                          optionRefs.current[idx] = el as unknown as HTMLButtonElement | null;
                        }}
                        id={`team-search-option-${idx}`}
                        role="option"
                        tabIndex={0}
                        aria-selected={isHighlighted}
                        onMouseEnter={() => setHighlightedIndex(idx)}
                        onClick={() => handleSelectTeam(team)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectTeam(team);
                          }
                        }}
                        className={`w-full min-h-[2.75rem] px-3 py-2 flex items-center justify-between gap-2.5 text-left transition-colors duration-150 cursor-pointer focus-visible:outline-none ${
                          isHighlighted
                            ? 'bg-theme-primary-subtle'
                            : 'hover:bg-theme-subtle'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <TeamAvatar src={team.badge} name={team.name} size="sm" />
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-semibold text-theme-main truncate leading-tight">
                              <span
                                role="button"
                                tabIndex={0}
                                aria-label={`View ${team.name} team information`}
                                title={`View ${team.name} full team information`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setIsOpen(false);
                                  setHighlightedIndex(-1);
                                  openTeamProfile({
                                    teamName: team.name,
                                    badge: team.badge,
                                    leagueCode: team.leagueCode,
                                    leagueName: team.leagueName,
                                    fixtureId: nm?.fixtureId,
                                  });
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setIsOpen(false);
                                    openTeamProfile({
                                      teamName: team.name,
                                      badge: team.badge,
                                      leagueCode: team.leagueCode,
                                      leagueName: team.leagueName,
                                      fixtureId: nm?.fixtureId,
                                    });
                                  }
                                }}
                                className="hover:text-theme-primary hover:underline decoration-theme-primary/50 underline-offset-2 cursor-pointer transition-colors"
                              >
                                {renderHighlightedTeamName(team.name, trimmedQuery)}
                              </span>
                            </div>
                            <div className="text-2xs text-theme-dim truncate mt-0.5 flex items-center gap-1.5">
                              {team.leagueName && (
                                <span className="truncate">{team.leagueName}</span>
                              )}
                              {nm && (
                                <>
                                  {team.leagueName && <span aria-hidden="true">·</span>}
                                  <span className="truncate tabular-nums">
                                    {isLiveMatch && nm.score
                                      ? `${nm.kickOffTime || 'Live'} (${nm.score.home}-${nm.score.away}) ${
                                          nm.isHome ? 'vs' : '@'
                                        } ${nm.opponent}`
                                      : `${nm.isHome ? 'vs' : '@'} ${nm.opponent}${
                                          nm.matchDate ? ` · ${nm.matchDate}` : ''
                                        }${nm.kickOffTime ? ` ${nm.kickOffTime}` : ''}`}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {isLiveMatch ? (
                            <span className="inline-flex items-center gap-1 text-2xs font-bold text-theme-live tabular-nums uppercase tracking-[0.04em]">
                              <span className="live-dot w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                              LIVE
                            </span>
                          ) : matchCountText ? (
                            <span className="text-2xs font-medium text-theme-sub tabular-nums">
                              {matchCountText}
                            </span>
                          ) : null}
                          <CornerDownLeft
                            className={`w-3.5 h-3.5 transition-opacity ${
                              isHighlighted ? 'text-theme-primary opacity-100' : 'text-theme-dim opacity-40'
                            }`}
                            aria-hidden="true"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : isFetchingSuggestions ? (
                <div className="px-3 py-4 flex items-center justify-center gap-2 text-xs text-theme-sub">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-theme-primary" />
                  <span>Searching teams...</span>
                </div>
              ) : (
                <div className="px-3 py-3.5 flex items-center justify-between gap-2 text-xs text-theme-sub">
                  <span className="truncate">
                    No team suggestions for &ldquo;{trimmedQuery}&rdquo;
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsOpen(false)}
                    className="text-2xs font-semibold text-theme-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Filter anyway
                  </button>
                </div>
              )}

              {/* Subtle Keyboard Hint Footer (Desktop) */}
              {suggestions.length > 0 && (
                <div className="hidden sm:flex items-center justify-between px-3 py-1.5 border-t border-theme-subdued bg-theme-subtle text-2xs text-theme-dim">
                  <span>↑↓ Navigate · ↵ Select team · Esc Close</span>
                  <button
                    type="button"
                    onClick={() => setIsOpen(false)}
                    className="font-medium text-theme-sub hover:text-theme-primary cursor-pointer"
                  >
                    Filter &ldquo;{trimmedQuery}&rdquo;
                  </button>
                </div>
              )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Zone 3: Primary Action (PWA Install, Account & Settings) */}
        <div className="flex items-center gap-1.5 shrink-0">
          <PWAInstallButton compact />
          {ACCOUNT_MANAGEMENT_ENABLED && authUser && onOpenAccount && (
            <button
              id="open-account-modal-btn"
              type="button"
              onClick={onOpenAccount}
              className="h-11 px-2.5 rounded-xl bg-theme-card hover:bg-theme-subtle border border-theme-subdued flex items-center gap-1.5 text-theme-main hover:text-theme-main focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors cursor-pointer max-w-[8.5rem]"
              title={`Account (${authUser.email})`}
              aria-label="Manage account"
            >
              <UserIcon className="w-3.5 h-3.5 text-theme-sub shrink-0" />
              <span className="text-xs font-medium truncate hidden sm:inline">
                {authUser.name}
              </span>
            </button>
          )}
          <button
            id="open-settings-modal-btn"
            type="button"
            onClick={onOpenSettings}
            className="w-11 h-11 rounded-xl hover:bg-theme-subtle flex items-center justify-center text-theme-sub hover:text-theme-main focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors cursor-pointer"
            title="Settings"
            aria-label="Settings"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </div>
    </header>
  );
});
