import React from 'react';
import { ChevronRight } from 'lucide-react';
import { BetSelection, Fixture } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import {
  extractMelbetOddFromScraped,
  resolveDisplayMarketOdds,
  resolvePickMarketKey,
} from '../core/marketEvaluator.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { Card, TeamAvatar, TeamName } from './ui/index.js';

interface FixtureCardProps {
  fixture: Fixture;
  onSelectDetail: (fixture: Fixture) => void;
  isSelected?: boolean;
  marketFilter?: string;
  onAddSelection?: (selection: BetSelection) => void;
  selectedMarketKey?: string;
  selectedSelections?: BetSelection[];
}

export const FixtureCard: React.FC<FixtureCardProps> = React.memo(({
  fixture,
  onSelectDetail,
  isSelected = false,
  marketFilter = 'MOST_LIKELY',
  onAddSelection,
  selectedMarketKey,
  selectedSelections = [],
}) => {
  const probs = fixture.probs;
  const hasPred = Boolean(fixture.hasPrediction || fixture.prediction || probs);
  const canBet = Boolean(
    onAddSelection &&
      fixture.status !== 'FINISHED' &&
      fixture.status !== 'CANCELLED' &&
      fixture.status !== 'POSTPONED'
  );
  const isSel = (marketKey: string) =>
    selectedMarketKey !== undefined
      ? selectedMarketKey === marketKey
      : selectedSelections.some((s) => s.fixtureId === fixture.id && s.marketKey === marketKey);

  const passesCardMinOdds = (marketKey: string, probability: number): boolean =>
    isAboveMinRecommendationOdds(probability, extractMelbetOddFromScraped(marketKey, fixture.marketOdds));

  const getOddsForMarket = (marketKey: string, probability: number): number =>
    resolveDisplayMarketOdds(marketKey, probability, fixture.marketOdds).odds;

  const handleAddBet = (e: React.MouseEvent, marketKey: string, marketName: string, prob: number) => {
    e.stopPropagation();
    if (!canBet || !onAddSelection) return;
    const odds = getOddsForMarket(marketKey, prob);
    onAddSelection({
      fixtureId: fixture.id,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      leagueName: fixture.leagueName || fixture.stage || 'League',
      marketKey,
      marketName,
      odds,
      matchDate: fixture.matchDate,
      kickOffTime: fixture.kickOffTime,
      timestamp: fixture.timestamp,
      score: fixture.score,
    });
  };

  const homePct = probs ? probs.home : (fixture.prediction ? Math.round((fixture.prediction.homeWinProb ?? 0) * 1000) / 10 : 0);
  const drawPct = probs ? probs.draw : (fixture.prediction ? Math.round((fixture.prediction.drawProb ?? 0) * 1000) / 10 : 0);
  const awayPct = probs ? probs.away : (fixture.prediction ? Math.round((fixture.prediction.awayWinProb ?? 0) * 1000) / 10 : 0);
  const over25Pct = probs ? probs.over25 : (fixture.prediction ? Math.round((fixture.prediction.over25Prob ?? 0) * 1000) / 10 : 0);
  const under25Pct = probs ? probs.under25 : Number((100 - over25Pct).toFixed(1));
  const bttsYesPct = probs ? probs.bttsYes : (fixture.prediction ? Math.round((fixture.prediction.bttsProb ?? 0) * 1000) / 10 : 0);
  const bttsNoPct = probs ? probs.bttsNo : Number((100 - bttsYesPct).toFixed(1));

  const dc1XPct = Number(Math.min(99, homePct + drawPct).toFixed(1));
  const dcX2Pct = Number(Math.min(99, awayPct + drawPct).toFixed(1));

  const pick = (() => {
    if (!hasPred) return null;
    if (marketFilter !== 'MOST_LIKELY' && fixture.activeMarketPick) {
      return passesCardMinOdds(fixture.activeMarketPick.key, fixture.activeMarketPick.probability)
        ? fixture.activeMarketPick
        : null;
    }
    if (marketFilter === 'COMBOS') {
      if (fixture.comboPick && passesCardMinOdds(fixture.comboPick.key, fixture.comboPick.probability)) {
        return fixture.comboPick;
      }
      return null;
    }
    if (marketFilter === 'DOUBLE_CHANCE') {
      if (fixture.dcPick && passesCardMinOdds(fixture.dcPick.key, fixture.dcPick.probability)) {
        return fixture.dcPick;
      }
      const bestDc = [
        { key: 'DOUBLE_CHANCE_1X' as const, label: `${fixture.homeTeam} or Draw (1X)`, pct: dc1XPct },
        { key: 'DOUBLE_CHANCE_X2' as const, label: `Draw or ${fixture.awayTeam} (X2)`, pct: dcX2Pct },
      ]
        .filter((c) => passesCardMinOdds(c.key, c.pct / 100))
        .sort((a, b) => b.pct - a.pct)[0];
      if (!bestDc) return null;
      return {
        key: bestDc.key,
        label: bestDc.label,
        probabilityPercent: bestDc.pct,
        probabilityFormatted: `${bestDc.pct.toFixed(1)}%`,
      };
    }
    if (marketFilter === 'OVER_UNDER') {
      const ouCandidates: Array<{ key: string; label: string; pct: number }> = [
        { key: 'OVER_25', label: 'Over 2.5 Goals', pct: over25Pct },
        { key: 'UNDER_25', label: 'Under 2.5 Goals', pct: under25Pct },
      ];
      if (typeof fixture.prediction?.over15Prob === 'number' && fixture.prediction.over15Prob > 0) {
        const o15 = Number((fixture.prediction.over15Prob * 100).toFixed(1));
        const u15 = Number((100 - o15).toFixed(1));
        ouCandidates.push({ key: 'OVER_15', label: 'Over 1.5 Goals', pct: o15 });
        ouCandidates.push({ key: 'UNDER_15', label: 'Under 1.5 Goals', pct: u15 });
      }
      if (typeof fixture.prediction?.over35Prob === 'number' && fixture.prediction.over35Prob > 0) {
        const o35 = Number((fixture.prediction.over35Prob * 100).toFixed(1));
        const u35 = Number((100 - o35).toFixed(1));
        ouCandidates.push({ key: 'OVER_35', label: 'Over 3.5 Goals', pct: o35 });
        ouCandidates.push({ key: 'UNDER_35', label: 'Under 3.5 Goals', pct: u35 });
      }
      const bestOu = ouCandidates
        .filter((c) => passesCardMinOdds(c.key, c.pct / 100))
        .sort((a, b) => b.pct - a.pct)[0];
      if (!bestOu) return null;
      return {
        key: bestOu.key,
        label: bestOu.label,
        probabilityPercent: bestOu.pct,
        probabilityFormatted: `${bestOu.pct.toFixed(1)}%`,
      };
    }
    if (marketFilter === 'BTTS') {
      const bestBtts = [
        { key: 'BTTS_YES' as const, label: 'Both Teams To Score (Yes)', pct: bttsYesPct },
        { key: 'BTTS_NO' as const, label: 'Both Teams To Score (No)', pct: bttsNoPct },
      ]
        .filter((c) => passesCardMinOdds(c.key, c.pct / 100))
        .sort((a, b) => b.pct - a.pct)[0];
      if (!bestBtts) return null;
      return {
        key: bestBtts.key,
        label: bestBtts.label,
        probabilityPercent: bestBtts.pct,
        probabilityFormatted: `${bestBtts.pct.toFixed(1)}%`,
      };
    }
    if (marketFilter === 'MOST_LIKELY' && fixture.highestPick) {
      if (!fixture.highestPick.key || passesCardMinOdds(fixture.highestPick.key, fixture.highestPick.probability)) {
        return fixture.highestPick;
      }
    }
    if (
      fixture.authoritativePick &&
      passesCardMinOdds(fixture.authoritativePick.key, fixture.authoritativePick.probability)
    ) {
      return fixture.authoritativePick;
    }
    return null;
  })();

  const pickKey = resolvePickMarketKey(pick, marketFilter);
  const isPickSelected = Boolean(pick && isSel(pickKey));

  const topPredictionLabel = pick
    ? `${pick.label} (${pick.probabilityFormatted})`
    : null;

  const convictionTier = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.convictionTier : undefined;
  const convictionReason = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.selectionReason : undefined;
  const isTwoWayCoinFlip =
    Boolean(pick) &&
    ((marketFilter === 'OVER_UNDER' && pick!.probabilityPercent < 60) ||
      ((marketFilter === 'BTTS' || marketFilter === 'DOUBLE_CHANCE') && pick!.probabilityPercent < 55));
  const isSkipPick = convictionTier === 'SKIP' || isTwoWayCoinFlip;

  const convictionLabel =
    convictionTier === 'ELITE'
      ? { text: 'Elite', cls: 'text-theme-primary font-semibold' }
      : convictionTier === 'HIGH'
      ? { text: 'High Conf.', cls: 'text-theme-success font-semibold' }
      : convictionTier === 'MEDIUM'
      ? { text: 'Moderate', cls: 'text-theme-warning font-medium' }
      : isSkipPick
      ? { text: 'Skip', cls: 'text-theme-dim font-medium' }
      : pick && pick.probabilityPercent >= 65
      ? { text: 'High Conf.', cls: 'text-theme-primary font-semibold' }
      : null;
  const { dateStr: localDate, timeStr: localTime } = formatMatchDateTime(fixture.matchDate, fixture.kickOffTime, fixture.timestamp);

  return (
    <Card
      id={`fixture-card-${fixture.id}`}
      surface={isSelected ? 'selected' : 'interactive'}
      padding="none"
      radius="xl"
      role="button"
      tabIndex={0}
      onClick={() => onSelectDetail(fixture)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectDetail(fixture);
        }
      }}
      className="list-item-contain p-3.5 flex flex-col justify-between"
    >
      <div>
        {/* Top Metadata */}
        <div className="flex items-center justify-between gap-2 mb-3 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 flex-nowrap overflow-hidden text-theme-dim">
            <span className="font-medium text-theme-sub truncate max-w-[11rem] text-xs">
              {fixture.stage || fixture.leagueName}
            </span>
            {fixture.status === 'LIVE' ? (
              <>
                <span aria-hidden="true" className="shrink-0">·</span>
                <span className="inline-flex items-center gap-1 text-xs font-semibold text-theme-live whitespace-nowrap shrink-0 tabular-nums">
                  <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                  <span>{fixture.minute ? `${fixture.minute}'` : 'Live'}</span>
                </span>
              </>
            ) : fixture.status === 'FINISHED' ? (
              <>
                <span aria-hidden="true" className="shrink-0">·</span>
                <span className="text-xs font-medium text-theme-dim whitespace-nowrap shrink-0">
                  FT
                </span>
              </>
            ) : (
              <>
                <span aria-hidden="true" className="shrink-0">·</span>
                <span className="text-xs font-normal tabular-nums whitespace-nowrap shrink-0 text-theme-dim">
                  {localDate}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap text-xs">
            {fixture.prediction?.tacticalContext?.steamSignal?.isConfirmedEdge && (
              <span
                className="font-semibold text-theme-primary"
                title={fixture.prediction.tacticalContext.steamSignal.description}
              >
                Steam
              </span>
            )}
            {fixture.prediction?.tacticalContext?.steamSignal?.isConfirmedEdge && convictionLabel && (
              <span aria-hidden="true" className="text-theme-dim">·</span>
            )}
            {convictionLabel && (
              <span
                className={convictionLabel.cls}
                title={convictionReason || undefined}
              >
                {convictionLabel.text}
              </span>
            )}
          </div>
        </div>

        {/* Teams Matchup Display: Stacked full-width rows on mobile, centered grid on sm+ */}
        <div className="flex flex-col gap-1.5 my-3 sm:hidden">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="sm" />
              <TeamName
                name={fixture.homeTeam}
                badge={fixture.homeBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
                className="min-w-0 block text-sm font-semibold text-theme-main leading-snug"
                title={fixture.homeTeam}
              />
            </div>
            {fixture.score && fixture.score.home !== undefined ? (
              <span className={`tabular-nums text-sm font-bold shrink-0 min-w-[1.25rem] text-right ${fixture.status === 'LIVE' ? 'text-theme-live' : 'text-theme-main'}`}>
                {fixture.score.home}
              </span>
            ) : (
              <span className="text-xs font-semibold text-theme-sub tabular-nums whitespace-nowrap shrink-0">
                {localTime}
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 flex-1 min-w-0">
              <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="sm" />
              <TeamName
                name={fixture.awayTeam}
                badge={fixture.awayBadge}
                leagueCode={fixture.league}
                leagueName={fixture.leagueName || fixture.stage}
                fixtureId={fixture.id}
                disabled
                className="min-w-0 block text-sm font-semibold text-theme-main leading-snug"
                title={fixture.awayTeam}
              />
            </div>
            {fixture.score && fixture.score.away !== undefined && (
              <span className={`tabular-nums text-sm font-bold shrink-0 min-w-[1.25rem] text-right ${fixture.status === 'LIVE' ? 'text-theme-live' : 'text-theme-main'}`}>
                {fixture.score.away}
              </span>
            )}
          </div>
        </div>

        <div className="hidden sm:grid sm:grid-cols-[1fr_auto_1fr] items-center gap-2.5 my-3">
          <div className="flex items-center gap-2 min-w-0">
            <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="sm" />
            <TeamName
              name={fixture.homeTeam}
              badge={fixture.homeBadge}
              leagueCode={fixture.league}
              leagueName={fixture.leagueName || fixture.stage}
              fixtureId={fixture.id}
              disabled
              className="min-w-0 block text-sm font-semibold text-theme-main truncate whitespace-nowrap"
              title={fixture.homeTeam}
            />
          </div>

          <div className="px-2 flex flex-col items-center justify-center shrink-0 tabular-nums">
            {fixture.score && fixture.score.home !== undefined ? (
              <span className={`text-base font-bold leading-none whitespace-nowrap ${fixture.status === 'LIVE' ? 'text-theme-live' : 'text-theme-main'}`}>
                {fixture.score.home} - {fixture.score.away}
              </span>
            ) : (
              <span className="text-xs font-semibold text-theme-sub whitespace-nowrap leading-none">
                {localTime}
              </span>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 min-w-0 text-right">
            <TeamName
              name={fixture.awayTeam}
              badge={fixture.awayBadge}
              leagueCode={fixture.league}
              leagueName={fixture.leagueName || fixture.stage}
              fixtureId={fixture.id}
              disabled
              className="min-w-0 block text-sm font-semibold text-theme-main truncate whitespace-nowrap"
              title={fixture.awayTeam}
            />
            <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="sm" />
          </div>
        </div>

        {/* Probability Bar Indicator */}
        {hasPred && (
          <div className="my-2.5 space-y-1.5">
            {marketFilter === 'DOUBLE_CHANCE' ? (
              <>
                <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued text-xs tabular-nums">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('DOUBLE_CHANCE_1X')}
                        onClick={(e) => handleAddBet(e, 'DOUBLE_CHANCE_1X', `${fixture.homeTeam} or Draw (1X)`, dc1XPct / 100)}
                        title="Tap to add 1X to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('DOUBLE_CHANCE_1X')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : dc1XPct >= dcX2Pct
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">1X</span>
                        <span className="font-semibold">{dc1XPct.toFixed(0)}%</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('DOUBLE_CHANCE_X2')}
                        onClick={(e) => handleAddBet(e, 'DOUBLE_CHANCE_X2', `Draw or ${fixture.awayTeam} (X2)`, dcX2Pct / 100)}
                        title="Tap to add X2 to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('DOUBLE_CHANCE_X2')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : dcX2Pct > dc1XPct
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">X2</span>
                        <span className="font-semibold">{dcX2Pct.toFixed(0)}%</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">1X · {dc1XPct.toFixed(0)}%</span>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">X2 · {dcX2Pct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-[2px] w-full bg-theme-subtle rounded-full flex overflow-hidden gap-px">
                  <div
                    style={{ width: `${(dc1XPct / Math.max(1, dc1XPct + dcX2Pct)) * 100}%` }}
                    className="bg-theme-primary/85 rounded-full transition-[width] duration-200"
                    title={`1X: ${dc1XPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${(dcX2Pct / Math.max(1, dc1XPct + dcX2Pct)) * 100}%` }}
                    className="bg-theme-main/55 rounded-full transition-[width] duration-200"
                    title={`X2: ${dcX2Pct.toFixed(1)}%`}
                  />
                </div>
              </>
            ) : marketFilter === 'OVER_UNDER' ? (
              <>
                <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued text-xs tabular-nums">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('OVER_25')}
                        onClick={(e) => handleAddBet(e, 'OVER_25', 'Over 2.5 Goals', over25Pct / 100)}
                        title="Tap to add Over 2.5 Goals to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('OVER_25')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : over25Pct >= 50
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">Over 2.5</span>
                        <span className="font-semibold">{over25Pct.toFixed(0)}%</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('UNDER_25')}
                        onClick={(e) => handleAddBet(e, 'UNDER_25', 'Under 2.5 Goals', under25Pct / 100)}
                        title="Tap to add Under 2.5 Goals to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('UNDER_25')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : under25Pct > 50
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">Under 2.5</span>
                        <span className="font-semibold">{under25Pct.toFixed(0)}%</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">Over 2.5 · {over25Pct.toFixed(0)}%</span>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">Under 2.5 · {under25Pct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-[2px] w-full bg-theme-subtle rounded-full flex overflow-hidden gap-px">
                  <div
                    style={{ width: `${over25Pct}%` }}
                    className="bg-theme-primary/85 rounded-full transition-[width] duration-200"
                    title={`Over 2.5 Goals: ${over25Pct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${under25Pct}%` }}
                    className="bg-theme-main/55 rounded-full transition-[width] duration-200"
                    title={`Under 2.5 Goals: ${under25Pct.toFixed(1)}%`}
                  />
                </div>
              </>
            ) : marketFilter === 'BTTS' ? (
              <>
                <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued text-xs tabular-nums">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('BTTS_YES')}
                        onClick={(e) => handleAddBet(e, 'BTTS_YES', 'Both Teams To Score (Yes)', bttsYesPct / 100)}
                        title="Tap to add BTTS Yes to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('BTTS_YES')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : bttsYesPct >= 50
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">BTTS Yes</span>
                        <span className="font-semibold">{bttsYesPct.toFixed(0)}%</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('BTTS_NO')}
                        onClick={(e) => handleAddBet(e, 'BTTS_NO', 'Both Teams To Score (No)', bttsNoPct / 100)}
                        title="Tap to add BTTS No to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2.5 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('BTTS_NO')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : bttsNoPct > 50
                            ? 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className="opacity-75">BTTS No</span>
                        <span className="font-semibold">{bttsNoPct.toFixed(0)}%</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">BTTS Yes · {bttsYesPct.toFixed(0)}%</span>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">BTTS No · {bttsNoPct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-[2px] w-full bg-theme-subtle rounded-full flex overflow-hidden gap-px">
                  <div
                    style={{ width: `${bttsYesPct}%` }}
                    className="bg-theme-primary/85 rounded-full transition-[width] duration-200"
                    title={`BTTS Yes: ${bttsYesPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${bttsNoPct}%` }}
                    className="bg-theme-main/55 rounded-full transition-[width] duration-200"
                    title={`BTTS No: ${bttsNoPct.toFixed(1)}%`}
                  />
                </div>
              </>
            ) : marketFilter !== 'MOST_LIKELY' && marketFilter !== '1X2' && pick ? (
              <>
                {canBet ? (
                  <button
                    type="button"
                    aria-pressed={isPickSelected}
                    onClick={(e) => handleAddBet(e, pickKey, pick.label, pick.probabilityPercent / 100)}
                    title={`Tap to add ${pick.label} to Bet Builder`}
                    className={`w-full min-h-[2.25rem] px-3 py-1.5 rounded-lg border flex items-center justify-between text-xs tabular-nums gap-2 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isPickSelected
                        ? 'bg-theme-primary border-theme-primary text-theme-primary-text'
                        : 'bg-theme-primary-subtle/50 border-theme-accent/20 text-theme-sub hover:bg-theme-primary-subtle'
                    }`}
                  >
                    <span className={`font-semibold truncate ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-main'}`}>
                      {pick.label}
                    </span>
                    <span className={`font-semibold shrink-0 ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-primary'}`}>
                      {pick.probabilityFormatted}
                    </span>
                  </button>
                ) : (
                  <div className="flex items-center justify-between text-xs tabular-nums text-theme-sub gap-2">
                    <span className="font-semibold text-theme-main truncate">{pick.label}</span>
                    <span className="font-semibold text-theme-primary shrink-0">{pick.probabilityFormatted}</span>
                  </div>
                )}
                <div className="h-[2px] w-full bg-theme-subtle rounded-full overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, pick.probabilityPercent)}%` }}
                    className="h-full bg-theme-primary/85 rounded-full transition-[width] duration-200"
                    title={`${pick.label}: ${pick.probabilityFormatted}`}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued text-xs tabular-nums">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('HOME_WIN')}
                        onClick={(e) => handleAddBet(e, 'HOME_WIN', `${fixture.homeTeam} Win`, homePct / 100)}
                        title="Tap to add Home Win to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('HOME_WIN')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : homePct >= 50
                            ? 'bg-theme-primary-subtle/75 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-main font-medium hover:bg-theme-subtle'
                        }`}
                      >
                        <span className={isSel('HOME_WIN') ? 'opacity-85' : 'text-theme-dim'}>1</span>
                        <span className="font-semibold">{homePct.toFixed(0)}%</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('DRAW')}
                        onClick={(e) => handleAddBet(e, 'DRAW', 'Draw', drawPct / 100)}
                        title="Tap to add Draw to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('DRAW')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : drawPct >= 35
                            ? 'bg-amber-500/12 text-theme-warning font-semibold hover:bg-amber-500/20'
                            : 'bg-transparent text-theme-sub font-normal hover:bg-theme-subtle hover:text-theme-main'
                        }`}
                      >
                        <span className={isSel('DRAW') ? 'opacity-85' : 'text-theme-dim'}>X</span>
                        <span className="font-medium">{drawPct.toFixed(0)}%</span>
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('AWAY_WIN')}
                        onClick={(e) => handleAddBet(e, 'AWAY_WIN', `${fixture.awayTeam} Win`, awayPct / 100)}
                        title="Tap to add Away Win to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1.5 flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent ${
                          isSel('AWAY_WIN')
                            ? 'bg-theme-primary text-theme-primary-text font-bold'
                            : awayPct >= 50
                            ? 'bg-theme-primary-subtle/75 text-theme-primary font-semibold hover:bg-theme-primary/20'
                            : 'bg-transparent text-theme-main font-medium hover:bg-theme-subtle'
                        }`}
                      >
                        <span className={isSel('AWAY_WIN') ? 'opacity-85' : 'text-theme-dim'}>2</span>
                        <span className="font-semibold">{awayPct.toFixed(0)}%</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">1 · {homePct.toFixed(0)}%</span>
                      <span className="flex-1 py-1.5 text-center font-normal text-theme-sub">X · {drawPct.toFixed(0)}%</span>
                      <span className="flex-1 py-1.5 text-center font-semibold text-theme-main">2 · {awayPct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-[2px] w-full bg-theme-subtle rounded-full flex overflow-hidden gap-px">
                  <div
                    style={{ width: `${homePct}%` }}
                    className="bg-theme-primary/85 rounded-full transition-[width] duration-200"
                    title={`Home Win: ${homePct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${drawPct}%` }}
                    className="bg-theme-dim/35 rounded-full transition-[width] duration-200"
                    title={`Draw: ${drawPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${awayPct}%` }}
                    className="bg-theme-main/55 rounded-full transition-[width] duration-200"
                    title={`Away Win: ${awayPct.toFixed(1)}%`}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Pick & Action Footer */}
      <div className="mt-3 pt-2.5 border-t border-theme-subdued flex items-center justify-between gap-2 text-xs min-w-0">
        {hasPred && isSkipPick ? (
          <span
            className="text-xs font-medium text-theme-dim truncate"
            title={convictionReason || 'Coin-flip / low-conviction match — no bet recommended'}
          >
            Skip · No actionable pick
          </span>
        ) : hasPred && topPredictionLabel && pick ? (
          canBet ? (
            <button
              type="button"
              aria-pressed={isPickSelected}
              onClick={(e) => handleAddBet(e, pickKey, pick.label, pick.probabilityPercent / 100)}
              title="Tap to add prediction pick to Bet Builder"
              className={`h-[2rem] min-h-[2rem] max-w-full flex items-center gap-1.5 min-w-0 truncate text-xs cursor-pointer touch-manipulation px-2.5 py-1 rounded-lg border transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                isPickSelected
                  ? 'bg-theme-primary border-theme-primary text-theme-primary-text'
                  : 'bg-theme-primary-subtle/60 border-theme-accent/20 hover:bg-theme-primary-subtle hover:border-theme-accent/45'
              }`}
            >
              <span className={`font-normal shrink-0 ${isPickSelected ? 'text-theme-primary-text/85' : 'text-theme-sub'}`}>
                Pick
              </span>
              <span className={`font-semibold truncate tabular-nums ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-model-pick'}`}>
                {topPredictionLabel}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0 truncate text-xs">
              <span className="text-theme-dim font-normal shrink-0">Pick</span>
              <span className="font-semibold text-theme-model-pick truncate tabular-nums">
                {topPredictionLabel}
              </span>
            </div>
          )
        ) : (
          <span className="text-xs font-normal text-theme-dim">Unpredicted</span>
        )}
        <div className="inline-flex items-center gap-0.5 text-xs font-medium text-theme-dim shrink-0">
          <span>Details</span>
          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
        </div>
      </div>
    </Card>
  );
});
