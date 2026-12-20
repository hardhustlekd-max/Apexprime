import React, { useEffect, useMemo, useState } from 'react';
import { Activity, BarChart3, Trophy } from 'lucide-react';
import {
  Fixture,
  LeagueStandingEntry,
  TeamEloTrendPoint,
  TeamProfileMatchRecord,
  TeamProfileSplitsStats,
  TeamProfileStandingAppearance,
} from '../../core/types.js';
import { Card, SectionHeader, TeamAvatar, TeamName } from '../ui/index.js';

export const COHORT_LABELS: Record<string, string> = {
  SENIOR_11V11: '',
  WOMEN_SENIOR: 'Women',
  YOUTH_U23: 'U23 / Reserves',
  YOUTH_U21: 'U21',
  YOUTH_U19: 'U19',
  YOUTH_ACADEMY: 'Youth Academy',
  NOVELTY_SMALL_SIDED: 'Small-Sided',
};

export function formatSigned(val: number, decimals = 0): string {
  if (!Number.isFinite(val)) return '0';
  const abs = Math.abs(val).toFixed(decimals);
  if (val > 0) return `+${abs}`;
  if (val < 0) return `-${abs}`;
  return decimals > 0 ? (0).toFixed(decimals) : '0';
}

export function formatPct(val: number): string {
  if (!Number.isFinite(val)) return '0%';
  return `${val.toFixed(1)}%`;
}

export function getZoneToneClass(zoneCode?: LeagueStandingEntry['zoneCode']): string {
  switch (zoneCode) {
    case 'PROMOTION':
      return 'bg-theme-success-subtle text-theme-success font-bold';
    case 'PLAYOFF':
      return 'bg-theme-info-subtle text-theme-info font-bold';
    case 'CONTINENTAL':
      return 'bg-theme-primary-subtle text-theme-primary font-bold';
    case 'RELEGATION_PLAYOFF':
      return 'bg-theme-warning-subtle text-theme-warning font-bold';
    case 'RELEGATION':
      return 'bg-theme-danger-subtle text-theme-danger font-bold';
    default:
      return 'text-theme-sub font-semibold';
  }
}

export function toMinimalFixtureFromMatchRecord(
  m: TeamProfileMatchRecord
): Fixture | null {
  if (!m.fixtureId) return null;
  return {
    id: m.fixtureId,
    providerId: 'FLASHSCORE',
    league: m.leagueCode || m.competition,
    leagueName: m.competition,
    matchDate: m.date,
    kickOffTime: m.kickOffTime || 'FT',
    homeTeam: m.homeTeam,
    awayTeam: m.awayTeam,
    status: 'FINISHED',
    score: { home: m.homeScore, away: m.awayScore },
  };
}

export const SingleTeamEloChart: React.FC<{
  teamName: string;
  currentElo: number;
  trend: TeamEloTrendPoint[];
}> = ({ teamName, currentElo, trend }) => {
  const [selectedIdx, setSelectedIdx] = useState<number>(trend.length);

  useEffect(() => {
    setSelectedIdx(trend.length);
  }, [trend.length, teamName]);

  const series = useMemo(() => {
    if (trend.length === 0) return [];
    const baseline = {
      slot: 0,
      elo: trend[0].eloBefore,
      point: null as TeamEloTrendPoint | null,
      label: 'Start',
    };
    const matchPoints = trend.map((pt, idx) => ({
      slot: idx + 1,
      elo: pt.eloAfter,
      point: pt as TeamEloTrendPoint | null,
      label: idx === trend.length - 1 ? 'Now' : `M${idx + 1}`,
    }));
    return [baseline, ...matchPoints];
  }, [trend]);

  const netDelta = useMemo(() => {
    if (trend.length === 0) return 0;
    return trend[trend.length - 1].eloAfter - trend[0].eloBefore;
  }, [trend]);

  const avgOppElo = useMemo(() => {
    if (trend.length === 0) return null;
    const sum = trend.reduce((acc, pt) => acc + pt.opponentElo, 0);
    return Math.round(sum / trend.length);
  }, [trend]);

  const geometry = useMemo(() => {
    const width = 460;
    const height = 164;
    const padLeft = 40;
    const padRight = 14;
    const padTop = 14;
    const padBottom = 24;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const values = series.map((s) => s.elo);
    const rawMin = Math.min(...values, currentElo, 1480);
    const rawMax = Math.max(...values, currentElo, 1520);
    const yMin = Math.floor((rawMin - 12) / 10) * 10;
    const yMax = Math.ceil((rawMax + 12) / 10) * 10;
    const span = Math.max(20, yMax - yMin);

    const xForSlot = (slot: number) =>
      padLeft + (slot / Math.max(1, series.length - 1)) * plotW;
    const yForElo = (elo: number) =>
      padTop + (1 - (elo - yMin) / span) * plotH;

    const midTick = Math.round(((yMin + yMax) / 2) / 10) * 10;
    const ticks = Array.from(new Set([yMin, midTick, yMax])).sort((a, b) => a - b);

    return { width, height, padLeft, padRight, padTop, plotW, plotH, yMin, yMax, ticks, xForSlot, yForElo };
  }, [series, currentElo]);

  if (trend.length === 0) {
    return (
      <Card surface="default" padding="md" radius="2xl" className="h-full flex flex-col justify-between">
        <SectionHeader
          title="Elo Rating Trajectory"
          icon={<Activity className="w-4 h-4 text-theme-primary" />}
          size="sm"
        />
        <div className="py-8 text-center text-xs text-theme-dim">
          Not enough historical matches to chart a rating trajectory yet.
        </div>
      </Card>
    );
  }

  const safeIdx = Math.min(selectedIdx, series.length - 1);
  const activeEntry = series[safeIdx];
  const pathD = series
    .map((s, idx) => `${idx === 0 ? 'M' : 'L'} ${geometry.xForSlot(s.slot).toFixed(1)} ${geometry.yForElo(s.elo).toFixed(1)}`)
    .join(' ');
  const areaD = `${pathD} L ${geometry.xForSlot(series[series.length - 1].slot).toFixed(1)} ${(geometry.padTop + geometry.plotH).toFixed(1)} L ${geometry.xForSlot(0).toFixed(1)} ${(geometry.padTop + geometry.plotH).toFixed(1)} Z`;

  return (
    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden flex flex-col">
      <div className="px-3.5 pt-3 pb-2 flex items-center justify-between gap-2 border-b border-theme-subdued">
        <div className="min-w-0">
          <SectionHeader
            title={`Elo Trajectory (${trend.length}M)`}
            icon={<Activity className="w-4 h-4 text-theme-primary" />}
            size="sm"
          />
        </div>
        <div className="flex items-center gap-3 text-xs tabular-nums shrink-0">
          <span
            className={`font-bold ${
              netDelta > 0
                ? 'text-theme-success'
                : netDelta < 0
                ? 'text-theme-danger'
                : 'text-theme-sub'
            }`}
          >
            {formatSigned(netDelta)} pts
          </span>
          {avgOppElo !== null && (
            <span className="text-theme-dim hidden sm:inline">Avg opp {avgOppElo}</span>
          )}
        </div>
      </div>

      <div className="px-3 pt-2.5 pb-1">
        <svg
          viewBox={`0 0 ${geometry.width} ${geometry.height}`}
          className="w-full h-auto block select-none overflow-visible"
          role="img"
          aria-label={`Elo rating trajectory for ${teamName}`}
        >
          <defs>
            <linearGradient id="teamEloAreaFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-default)" stopOpacity="0.18" />
              <stop offset="100%" stopColor="var(--accent-default)" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {geometry.ticks.map((tick) => {
            const y = geometry.yForElo(tick);
            const isNeutral = tick === 1500;
            return (
              <g key={tick}>
                <line
                  x1={geometry.padLeft}
                  y1={y}
                  x2={geometry.width - geometry.padRight}
                  y2={y}
                  stroke="currentColor"
                  strokeOpacity={isNeutral ? 0.2 : 0.08}
                  strokeDasharray={isNeutral ? '3 3' : undefined}
                  strokeWidth={1}
                />
                <text
                  x={geometry.padLeft - 6}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-[var(--text-muted)] text-2xs tabular-nums"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          <path d={areaD} fill="url(#teamEloAreaFill)" />
          <path
            d={pathD}
            fill="none"
            stroke="var(--accent-default)"
            strokeWidth={2.4}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          <line
            x1={geometry.xForSlot(safeIdx)}
            y1={geometry.padTop}
            x2={geometry.xForSlot(safeIdx)}
            y2={geometry.padTop + geometry.plotH}
            stroke="currentColor"
            strokeOpacity={0.2}
            strokeDasharray="2 3"
            strokeWidth={1}
          />

          {series.map((s) => {
            const cx = geometry.xForSlot(s.slot);
            const cy = geometry.yForElo(s.elo);
            const isSelected = s.slot === safeIdx;
            return (
              <g key={s.slot}>
                {isSelected && (
                  <circle cx={cx} cy={cy} r={8} fill="var(--accent-default)" fillOpacity={0.2} />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={isSelected ? 4.5 : 3.2}
                  fill="var(--accent-default)"
                  stroke="var(--bg-card)"
                  strokeWidth={1.6}
                />
                <text
                  x={cx}
                  y={geometry.height - 5}
                  textAnchor="middle"
                  className={`text-2xs font-semibold tabular-nums ${
                    isSelected ? 'fill-[var(--text-primary)]' : 'fill-[var(--text-muted)]'
                  }`}
                >
                  {s.label}
                </text>
              </g>
            );
          })}

          {series.map((s) => {
            const colW = geometry.plotW / Math.max(1, series.length - 1);
            const x = geometry.xForSlot(s.slot) - colW / 2;
            return (
              <rect
                key={`hit-${s.slot}`}
                x={x}
                y={0}
                width={colW}
                height={geometry.height}
                fill="transparent"
                className="cursor-pointer"
                onMouseEnter={() => setSelectedIdx(s.slot)}
                onClick={() => setSelectedIdx(s.slot)}
              />
            );
          })}
        </svg>
      </div>

      <div className="px-3.5 py-2.5 border-t border-theme-subdued bg-theme-subtle/40 flex items-center justify-between gap-2 text-xs tabular-nums min-w-0">
        {activeEntry?.point ? (
          <>
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <span
                className={`font-bold shrink-0 ${
                  activeEntry.point.result === 'W'
                    ? 'text-theme-success'
                    : activeEntry.point.result === 'L'
                    ? 'text-theme-danger'
                    : 'text-theme-warning'
                }`}
              >
                {activeEntry.point.result}
              </span>
              <span className="text-theme-dim shrink-0">
                {activeEntry.point.isHome ? 'H' : 'A'}
              </span>
              <span className="text-theme-dim shrink-0">vs</span>
              <TeamName
                name={activeEntry.point.opponent}
                className="font-semibold text-theme-main truncate"
              />
              <span className="text-theme-dim shrink-0 hidden sm:inline">
                ({activeEntry.point.opponentElo})
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-theme-sub">
                {activeEntry.point.goalsFor}–{activeEntry.point.goalsAgainst}
              </span>
              <span
                className={`font-semibold ${
                  activeEntry.point.eloDelta > 0
                    ? 'text-theme-success'
                    : activeEntry.point.eloDelta < 0
                    ? 'text-theme-danger'
                    : 'text-theme-sub'
                }`}
              >
                {formatSigned(activeEntry.point.eloDelta)}
              </span>
              <span className="font-bold text-theme-main">{activeEntry.elo}</span>
            </div>
          </>
        ) : (
          <>
            <span className="text-theme-sub truncate">{teamName} · Starting Baseline</span>
            <span className="font-bold text-theme-primary shrink-0">{activeEntry?.elo ?? currentElo}</span>
          </>
        )}
      </div>
    </Card>
  );
};

export const HomeAwaySplitCard: React.FC<{
  overall: TeamProfileSplitsStats;
  home: TeamProfileSplitsStats;
  away: TeamProfileSplitsStats;
}> = ({ overall, home, away }) => {
  const rows: Array<{
    label: string;
    o: string;
    h: string;
    a: string;
    emphasize?: boolean;
  }> = [
    { label: 'Played', o: String(overall.matchesPlayed), h: String(home.matchesPlayed), a: String(away.matchesPlayed) },
    {
      label: 'W–D–L',
      o: `${overall.wins}-${overall.draws}-${overall.losses}`,
      h: `${home.wins}-${home.draws}-${home.losses}`,
      a: `${away.wins}-${away.draws}-${away.losses}`,
    },
    { label: 'Win Rate', o: formatPct(overall.winRatePct), h: formatPct(home.winRatePct), a: formatPct(away.winRatePct), emphasize: true },
    { label: 'Points / Game', o: overall.ppg.toFixed(2), h: home.ppg.toFixed(2), a: away.ppg.toFixed(2), emphasize: true },
    { label: 'Goals For / Game', o: overall.avgGoalsFor.toFixed(2), h: home.avgGoalsFor.toFixed(2), a: away.avgGoalsFor.toFixed(2) },
    { label: 'Goals Against / Game', o: overall.avgGoalsAgainst.toFixed(2), h: home.avgGoalsAgainst.toFixed(2), a: away.avgGoalsAgainst.toFixed(2) },
    { label: 'Clean Sheets', o: formatPct(overall.cleanSheetPct), h: formatPct(home.cleanSheetPct), a: formatPct(away.cleanSheetPct) },
    { label: 'BTTS Yes', o: formatPct(overall.bttsPct), h: formatPct(home.bttsPct), a: formatPct(away.bttsPct) },
    { label: 'Over 2.5 Goals', o: formatPct(overall.over25Pct), h: formatPct(home.over25Pct), a: formatPct(away.over25Pct) },
  ];

  return (
    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
      <div className="px-3.5 pt-3 pb-2 border-b border-theme-subdued flex items-center justify-between gap-2">
        <SectionHeader
          title="Home vs Away Splits"
          icon={<BarChart3 className="w-4 h-4 text-theme-primary" />}
          size="sm"
        />
        <span className="text-2xs text-theme-dim tabular-nums">
          Last {overall.matchesPlayed}M
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs tabular-nums border-collapse">
          <thead>
            <tr className="bg-theme-subtle/40 text-2xs font-semibold text-theme-dim border-b border-theme-subdued">
              <th className="py-2 pl-3.5 pr-2 text-left">Metric</th>
              <th className="py-2 px-2 text-right">All</th>
              <th className="py-2 px-2 text-right text-theme-primary">Home</th>
              <th className="py-2 pl-2 pr-3.5 text-right text-theme-info">Away</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subdued)]">
            {rows.map((r) => (
              <tr key={r.label} className="hover:bg-theme-subtle/30">
                <td className="py-2 pl-3.5 pr-2 text-theme-sub font-medium whitespace-nowrap">{r.label}</td>
                <td className={`py-2 px-2 text-right whitespace-nowrap ${r.emphasize ? 'font-bold text-theme-main' : 'text-theme-main font-medium'}`}>
                  {r.o}
                </td>
                <td className="py-2 px-2 text-right whitespace-nowrap font-semibold text-theme-main">{r.h}</td>
                <td className="py-2 pl-2 pr-3.5 text-right whitespace-nowrap font-semibold text-theme-main">{r.a}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
};

export const StandingAppearanceCard: React.FC<{
  appearance: TeamProfileStandingAppearance;
  highlightTeamName: string;
}> = ({ appearance, highlightTeamName }) => {
  const lowerTarget = highlightTeamName.trim().toLowerCase();
  const rows = appearance.table.table || [];

  return (
    <Card surface="default" padding="none" radius="2xl" className="overflow-hidden">
      <div className="px-3.5 py-2.5 border-b border-theme-subdued flex flex-wrap items-center justify-between gap-2 bg-theme-subtle/30">
        <div className="flex items-center gap-2 min-w-0">
          <Trophy className="w-4 h-4 text-theme-primary shrink-0" />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-theme-main truncate">
              {appearance.leagueName}
              {appearance.groupName ? ` · ${appearance.groupName}` : ''}
            </div>
            <div className="text-2xs text-theme-dim truncate">
              {appearance.country}
              {appearance.season ? ` · ${appearance.season}` : ''}
              {appearance.zoneLabel ? ` · ${appearance.zoneLabel}` : ''}
            </div>
          </div>
        </div>

        <div className="text-xs font-bold tabular-nums text-theme-primary shrink-0">
          #{appearance.rank} of {appearance.totalTeams} · {appearance.points} pts
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse tabular-nums">
          <thead>
            <tr className="bg-theme-subtle/50 text-2xs font-semibold text-theme-dim border-b border-theme-subdued">
              <th className="py-2 pl-3 pr-1 text-center w-9">#</th>
              <th className="py-2 px-2 text-left">Team</th>
              <th className="py-2 px-1.5 text-center">MP</th>
              <th className="py-2 px-1.5 text-center hidden sm:table-cell">W</th>
              <th className="py-2 px-1.5 text-center hidden sm:table-cell">D</th>
              <th className="py-2 px-1.5 text-center hidden sm:table-cell">L</th>
              <th className="py-2 px-1.5 text-center hidden md:table-cell">GF:GA</th>
              <th className="py-2 px-1.5 text-center">GD</th>
              <th className="py-2 pl-1.5 pr-3 text-center font-bold text-theme-main">PTS</th>
              <th className="py-2 pl-1 pr-3 text-center hidden sm:table-cell">Form</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subdued)]">
            {rows.map((row) => {
              const isSelf =
                row.teamName.trim().toLowerCase() === lowerTarget ||
                row.rank === appearance.rank;
              const gd = row.goalDifference;
              return (
                <tr
                  key={`${row.rank}-${row.teamName}`}
                  className={
                    isSelf
                      ? 'bg-theme-primary-subtle font-semibold'
                      : 'hover:bg-theme-subtle/40 transition-colors'
                  }
                >
                  <td className="py-1.5 pl-3 pr-1 text-center">
                    <span
                      title={row.zoneLabel || undefined}
                      className={`inline-flex items-center justify-center w-[1.375rem] h-[1.375rem] rounded-md text-2xs ${getZoneToneClass(
                        row.zoneCode
                      )}`}
                    >
                      {row.rank}
                    </span>
                  </td>
                  <td className="py-1.5 px-2 max-w-[12.5rem]">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <TeamAvatar src={row.badge} name={row.teamName} size="xs" />
                      <TeamName
                        name={row.teamName}
                        badge={row.badge}
                        leagueCode={appearance.leagueCode}
                        leagueName={appearance.leagueName}
                        disabled={isSelf}
                        className={`truncate ${
                          isSelf ? 'text-theme-primary font-bold' : 'text-theme-main font-medium'
                        }`}
                      />
                    </div>
                  </td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub">{row.played}</td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub hidden sm:table-cell">{row.won}</td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub hidden sm:table-cell">{row.drawn}</td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub hidden sm:table-cell">{row.lost}</td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub hidden md:table-cell">{row.goalsFor}:{row.goalsAgainst}</td>
                  <td className="py-1.5 px-1.5 text-center text-theme-sub">{gd > 0 ? `+${gd}` : gd}</td>
                  <td className="py-1.5 pl-1.5 pr-3 text-center font-bold text-theme-main">{row.points}</td>
                  <td className="py-1.5 pl-1 pr-3 hidden sm:table-cell">
                    <div className="flex items-center justify-center gap-0.5">
                      {(row.form || []).slice(0, 5).map((r, i) => (
                        <span
                          key={i}
                          className={`w-4 h-4 rounded-sm text-2xs font-bold flex items-center justify-center leading-none ${
                            r === 'W'
                              ? 'bg-theme-success-subtle text-theme-success'
                              : r === 'D'
                              ? 'bg-theme-warning-subtle text-theme-warning'
                              : 'bg-theme-danger-subtle text-theme-danger'
                          }`}
                        >
                          {r}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
};
