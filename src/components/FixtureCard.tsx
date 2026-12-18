import React from 'react';
import { BetSelection, Fixture } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import { isAboveMinRecommendationOdds } from '../core/oddsMath.js';
import { Card, TeamAvatar } from './ui/index.js';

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

  const getMelbetOddsOnly = (marketKey: string): number | undefined => {
    const mOdds = fixture.marketOdds;
    if (!mOdds || mOdds.provider !== 'MELBET') return undefined;
    const mapped = mOdds.marketOddsByKey?.[marketKey as keyof typeof mOdds.marketOddsByKey];
    if (mapped && mapped > 1.01) return mapped;
    if (marketKey === 'HOME_WIN' && mOdds.homeOdds && mOdds.homeOdds > 1.01) return mOdds.homeOdds;
    if (marketKey === 'DRAW' && mOdds.drawOdds && mOdds.drawOdds > 1.01) return mOdds.drawOdds;
    if (marketKey === 'AWAY_WIN' && mOdds.awayOdds && mOdds.awayOdds > 1.01) return mOdds.awayOdds;
    if (marketKey === 'DOUBLE_CHANCE_1X' && mOdds.dc1XOdds && mOdds.dc1XOdds > 1.01) return mOdds.dc1XOdds;
    if (marketKey === 'DOUBLE_CHANCE_X2' && mOdds.dcX2Odds && mOdds.dcX2Odds > 1.01) return mOdds.dcX2Odds;
    if (marketKey === 'DOUBLE_CHANCE_12' && mOdds.dc12Odds && mOdds.dc12Odds > 1.01) return mOdds.dc12Odds;
    if (marketKey === 'DNB_HOME' && mOdds.dnbHomeOdds && mOdds.dnbHomeOdds > 1.01) return mOdds.dnbHomeOdds;
    if (marketKey === 'DNB_AWAY' && mOdds.dnbAwayOdds && mOdds.dnbAwayOdds > 1.01) return mOdds.dnbAwayOdds;
    if (marketKey === 'OVER_15' && mOdds.over15Odds && mOdds.over15Odds > 1.01) return mOdds.over15Odds;
    if (marketKey === 'UNDER_15' && mOdds.under15Odds && mOdds.under15Odds > 1.01) return mOdds.under15Odds;
    if (marketKey === 'OVER_25' && mOdds.over25Odds && mOdds.over25Odds > 1.01) return mOdds.over25Odds;
    if (marketKey === 'UNDER_25' && mOdds.under25Odds && mOdds.under25Odds > 1.01) return mOdds.under25Odds;
    if (marketKey === 'OVER_35' && mOdds.over35Odds && mOdds.over35Odds > 1.01) return mOdds.over35Odds;
    if (marketKey === 'UNDER_35' && mOdds.under35Odds && mOdds.under35Odds > 1.01) return mOdds.under35Odds;
    if (marketKey === 'OVER_45' && mOdds.over45Odds && mOdds.over45Odds > 1.01) return mOdds.over45Odds;
    if (marketKey === 'UNDER_45' && mOdds.under45Odds && mOdds.under45Odds > 1.01) return mOdds.under45Odds;
    if (marketKey === 'BTTS_YES' && mOdds.bttsYesOdds && mOdds.bttsYesOdds > 1.01) return mOdds.bttsYesOdds;
    if (marketKey === 'BTTS_NO' && mOdds.bttsNoOdds && mOdds.bttsNoOdds > 1.01) return mOdds.bttsNoOdds;
    return undefined;
  };

  const passesCardMinOdds = (marketKey: string, probability: number): boolean =>
    isAboveMinRecommendationOdds(probability, getMelbetOddsOnly(marketKey));

  const getOddsForMarket = (marketKey: string, probability: number): number => {
    const melbetOdd = getMelbetOddsOnly(marketKey);
    if (melbetOdd && melbetOdd > 1.01) return melbetOdd;
    const rawFair = probability > 0 ? 1 / probability : 1.5;
    return Number(Math.max(1.02, Math.min(50, rawFair)).toFixed(2));
  };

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
      const bestOu = [
        { key: 'OVER_25' as const, label: 'Over 2.5 Goals', pct: over25Pct },
        { key: 'UNDER_25' as const, label: 'Under 2.5 Goals', pct: under25Pct },
      ]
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

  const resolvePickKey = (p: typeof pick): string => {
    if (!p) return 'HOME_WIN';
    if ('key' in p && p.key) return p.key;
    const t = 'type' in p ? p.type : undefined;
    if (t === '1') return 'HOME_WIN';
    if (t === 'X') return 'DRAW';
    if (t === '2') return 'AWAY_WIN';
    if (t === 'O2.5') return 'OVER_25';
    if (t === 'U2.5') return 'UNDER_25';
    if (t === 'BTTS_Y') return 'BTTS_YES';
    if (t === 'BTTS_N') return 'BTTS_NO';
    if (t === '1X') return 'DOUBLE_CHANCE_1X';
    if (t === 'X2') return 'DOUBLE_CHANCE_X2';
    return marketFilter === '1X2' ? 'HOME_WIN' : 'OVER_25';
  };

  const pickKey = resolvePickKey(pick);
  const isPickSelected = Boolean(pick && isSel(pickKey));

  const topPredictionLabel = pick
    ? `${pick.label} (${pick.probabilityFormatted})`
    : null;

  const convictionTier = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.convictionTier : undefined;
  const convictionReason = marketFilter === 'MOST_LIKELY' ? fixture.mostLikelyOutcome?.selectionReason : undefined;
  const isTwoWayCoinFlip =
    (marketFilter === 'OVER_UNDER' || marketFilter === 'BTTS' || marketFilter === 'DOUBLE_CHANCE') &&
    Boolean(pick && pick.probabilityPercent < 55);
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
      className="list-item-contain p-3 flex flex-col justify-between"
    >
      <div>
        {/* Top Metadata */}
        <div className="flex items-center justify-between gap-2 mb-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 flex-nowrap overflow-hidden text-theme-sub">
            <span className="font-medium text-theme-main truncate max-w-[10.5rem] text-xs">
              {fixture.stage || fixture.leagueName}
            </span>
            <span aria-hidden="true" className="text-theme-dim shrink-0">·</span>
            {fixture.status === 'LIVE' ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold bg-rose-500/12 text-theme-danger whitespace-nowrap shrink-0">
                <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
                <span>{fixture.minute ? `${fixture.minute}'` : 'LIVE'}</span>
              </span>
            ) : fixture.status === 'FINISHED' ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-xs font-bold bg-emerald-500/12 text-theme-success whitespace-nowrap shrink-0">
                FT
              </span>
            ) : (
              <span className="text-xs font-normal tabular-nums whitespace-nowrap shrink-0 text-theme-sub">
                {localDate} · {localTime}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
            {convictionLabel && (
              <span
                className={`text-xs tracking-wide ${convictionLabel.cls}`}
                title={convictionReason || undefined}
              >
                {convictionLabel.text}
              </span>
            )}
          </div>
        </div>

        {/* Teams Display */}
        <div className="grid grid-cols-12 items-center gap-1.5 my-2">
          <div className="col-span-5 flex items-center gap-1.5 min-w-0">
            <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="sm" />
            <span className="text-base font-semibold text-theme-main truncate whitespace-nowrap" title={fixture.homeTeam}>
              {fixture.homeTeam}
            </span>
          </div>

          <div className="col-span-2 flex items-center justify-center shrink-0">
            {fixture.score && fixture.score.home !== undefined ? (
              <span className={`text-base tabular-nums font-bold whitespace-nowrap ${fixture.status === 'LIVE' ? 'text-theme-live' : 'text-theme-main'}`}>
                {fixture.score.home} - {fixture.score.away}
              </span>
            ) : (
              <span className="text-2xs font-medium text-theme-dim uppercase tracking-wider whitespace-nowrap">vs</span>
            )}
          </div>

          <div className="col-span-5 flex items-center justify-end gap-1.5 min-w-0 text-right">
            <span className="text-base font-semibold text-theme-main truncate whitespace-nowrap" title={fixture.awayTeam}>
              {fixture.awayTeam}
            </span>
            <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="sm" />
          </div>
        </div>

        {/* Probability Bar Indicator */}
        {hasPred && (
          <div className="my-2 space-y-1.5">
            {marketFilter === 'DOUBLE_CHANCE' ? (
              <>
                <div className="flex items-center justify-between text-xs tabular-nums text-theme-sub gap-2">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('DOUBLE_CHANCE_1X')}
                        onClick={(e) => handleAddBet(e, 'DOUBLE_CHANCE_1X', `${fixture.homeTeam} or Draw (1X)`, dc1XPct / 100)}
                        title="Tap to add 1X to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('DOUBLE_CHANCE_1X')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        1X · {dc1XPct.toFixed(0)}%
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('DOUBLE_CHANCE_X2')}
                        onClick={(e) => handleAddBet(e, 'DOUBLE_CHANCE_X2', `Draw or ${fixture.awayTeam} (X2)`, dcX2Pct / 100)}
                        title="Tap to add X2 to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('DOUBLE_CHANCE_X2')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        X2 · {dcX2Pct.toFixed(0)}%
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-theme-main">1X · {dc1XPct.toFixed(0)}%</span>
                      <span className="font-semibold text-theme-main">X2 · {dcX2Pct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-1.5 w-full bg-theme-subtle rounded-full flex overflow-hidden gap-0.5">
                  <div
                    style={{ width: `${(dc1XPct / Math.max(1, dc1XPct + dcX2Pct)) * 100}%` }}
                    className="bg-theme-primary rounded-full transition-[width] duration-200"
                    title={`1X: ${dc1XPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${(dcX2Pct / Math.max(1, dc1XPct + dcX2Pct)) * 100}%` }}
                    className="bg-theme-main/70 rounded-full transition-[width] duration-200"
                    title={`X2: ${dcX2Pct.toFixed(1)}%`}
                  />
                </div>
              </>
            ) : marketFilter === 'OVER_UNDER' ? (
              <>
                <div className="flex items-center justify-between text-xs tabular-nums text-theme-sub gap-2">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('OVER_25')}
                        onClick={(e) => handleAddBet(e, 'OVER_25', 'Over 2.5 Goals', over25Pct / 100)}
                        title="Tap to add Over 2.5 Goals to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('OVER_25')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        Over 2.5 · {over25Pct.toFixed(0)}%
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('UNDER_25')}
                        onClick={(e) => handleAddBet(e, 'UNDER_25', 'Under 2.5 Goals', under25Pct / 100)}
                        title="Tap to add Under 2.5 Goals to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('UNDER_25')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        Under 2.5 · {under25Pct.toFixed(0)}%
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-theme-main">Over 2.5 · {over25Pct.toFixed(0)}%</span>
                      <span className="font-semibold text-theme-main">Under 2.5 · {under25Pct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-1.5 w-full bg-theme-subtle rounded-full flex overflow-hidden gap-0.5">
                  <div
                    style={{ width: `${over25Pct}%` }}
                    className="bg-theme-primary rounded-full transition-[width] duration-200"
                    title={`Over 2.5 Goals: ${over25Pct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${under25Pct}%` }}
                    className="bg-theme-main/70 rounded-full transition-[width] duration-200"
                    title={`Under 2.5 Goals: ${under25Pct.toFixed(1)}%`}
                  />
                </div>
              </>
            ) : marketFilter === 'BTTS' ? (
              <>
                <div className="flex items-center justify-between text-xs tabular-nums text-theme-sub gap-2">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('BTTS_YES')}
                        onClick={(e) => handleAddBet(e, 'BTTS_YES', 'Both Teams To Score (Yes)', bttsYesPct / 100)}
                        title="Tap to add BTTS Yes to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('BTTS_YES')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        BTTS Yes · {bttsYesPct.toFixed(0)}%
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('BTTS_NO')}
                        onClick={(e) => handleAddBet(e, 'BTTS_NO', 'Both Teams To Score (No)', bttsNoPct / 100)}
                        title="Tap to add BTTS No to Bet Builder"
                        className={`min-h-[2.25rem] px-2.5 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('BTTS_NO')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        BTTS No · {bttsNoPct.toFixed(0)}%
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-theme-main">BTTS Yes · {bttsYesPct.toFixed(0)}%</span>
                      <span className="font-semibold text-theme-main">BTTS No · {bttsNoPct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-1.5 w-full bg-theme-subtle rounded-full flex overflow-hidden gap-0.5">
                  <div
                    style={{ width: `${bttsYesPct}%` }}
                    className="bg-theme-primary rounded-full transition-[width] duration-200"
                    title={`BTTS Yes: ${bttsYesPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${bttsNoPct}%` }}
                    className="bg-theme-main/70 rounded-full transition-[width] duration-200"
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
                    className={`w-full min-h-[2.25rem] px-2.5 py-1 rounded-lg flex items-center justify-between text-xs tabular-nums gap-2 cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                      isPickSelected
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'bg-theme-subtle text-theme-sub hover:bg-theme-primary/15'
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
                <div className="h-1.5 w-full bg-theme-subtle rounded-full overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, pick.probabilityPercent)}%` }}
                    className="h-full bg-theme-primary rounded-full transition-[width] duration-200"
                    title={`${pick.label}: ${pick.probabilityFormatted}`}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between text-xs tabular-nums text-theme-sub gap-1.5">
                  {canBet ? (
                    <>
                      <button
                        type="button"
                        aria-pressed={isSel('HOME_WIN')}
                        onClick={(e) => handleAddBet(e, 'HOME_WIN', `${fixture.homeTeam} Win`, homePct / 100)}
                        title="Tap to add Home Win to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('HOME_WIN')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        1 · {homePct.toFixed(0)}%
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('DRAW')}
                        onClick={(e) => handleAddBet(e, 'DRAW', 'Draw', drawPct / 100)}
                        title="Tap to add Draw to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1 rounded-lg cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('DRAW')
                            ? 'bg-theme-primary text-theme-primary-text font-semibold'
                            : 'bg-theme-subtle text-theme-sub font-medium hover:bg-theme-primary/15'
                        }`}
                      >
                        X · {drawPct.toFixed(0)}%
                      </button>
                      <button
                        type="button"
                        aria-pressed={isSel('AWAY_WIN')}
                        onClick={(e) => handleAddBet(e, 'AWAY_WIN', `${fixture.awayTeam} Win`, awayPct / 100)}
                        title="Tap to add Away Win to Bet Builder"
                        className={`flex-1 min-h-[2.25rem] px-2 py-1 rounded-lg font-semibold cursor-pointer touch-manipulation transition-colors duration-150 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                          isSel('AWAY_WIN')
                            ? 'bg-theme-primary text-theme-primary-text'
                            : 'bg-theme-subtle text-theme-main hover:bg-theme-primary/15'
                        }`}
                      >
                        2 · {awayPct.toFixed(0)}%
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-theme-main">1 · {homePct.toFixed(0)}%</span>
                      <span className="font-normal text-theme-sub shrink-0">X · {drawPct.toFixed(0)}%</span>
                      <span className="font-semibold text-theme-main">2 · {awayPct.toFixed(0)}%</span>
                    </>
                  )}
                </div>
                <div className="h-1.5 w-full bg-theme-subtle rounded-full flex overflow-hidden gap-0.5">
                  <div
                    style={{ width: `${homePct}%` }}
                    className="bg-theme-primary rounded-full transition-[width] duration-200"
                    title={`Home Win: ${homePct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${drawPct}%` }}
                    className="bg-theme-dim/40 rounded-full transition-[width] duration-200"
                    title={`Draw: ${drawPct.toFixed(1)}%`}
                  />
                  <div
                    style={{ width: `${awayPct}%` }}
                    className="bg-theme-main/70 rounded-full transition-[width] duration-200"
                    title={`Away Win: ${awayPct.toFixed(1)}%`}
                  />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Pick & Action Footer */}
      <div className="mt-2 pt-1.5 flex items-center justify-between gap-2 text-xs min-w-0">
        {hasPred && isSkipPick ? (
          <span
            className="text-xs font-medium text-theme-dim truncate"
            title={convictionReason || 'Coin-flip / low-conviction match — no bet recommended'}
          >
            Skip · No Actionable Pick
          </span>
        ) : hasPred && topPredictionLabel && pick ? (
          canBet ? (
            <button
              type="button"
              aria-pressed={isPickSelected}
              onClick={(e) => handleAddBet(e, pickKey, pick.label, pick.probabilityPercent / 100)}
              title="Tap to add prediction pick to Bet Builder"
              className={`h-[2.25rem] min-h-[2.25rem] max-w-full flex items-center gap-1.5 min-w-0 truncate text-xs cursor-pointer touch-manipulation px-2.5 py-1 -mx-1 rounded-lg transition-colors duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                isPickSelected
                  ? 'bg-theme-primary text-theme-primary-text'
                  : 'bg-theme-subtle hover:bg-theme-primary/15'
              }`}
            >
              <span className={`font-normal shrink-0 ${isPickSelected ? 'text-theme-primary-text/85' : 'text-theme-sub'}`}>
                Pick:
              </span>
              <span className={`font-semibold truncate tabular-nums ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-model-pick'}`}>
                {topPredictionLabel}
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-1.5 min-w-0 truncate text-sm">
              <span className="text-theme-sub font-normal shrink-0">Pick:</span>
              <span className="font-semibold text-theme-model-pick truncate tabular-nums">
                {topPredictionLabel}
              </span>
            </div>
          )
        ) : (
          <span className="text-xs font-normal text-theme-dim">Unpredicted</span>
        )}
        <div className="text-xs font-medium text-theme-primary shrink-0">
          <span>Analysis</span>
        </div>
      </div>
    </Card>
  );
});
