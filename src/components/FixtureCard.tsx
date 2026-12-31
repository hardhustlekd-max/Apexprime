import React from 'react';
import { ChevronDown } from 'lucide-react';
import { BetSelection, Fixture } from '../core/types.js';
import { formatMatchDateTime } from '../core/dateUtils.js';
import {
  extractMelbetOddFromScraped,
  resolveMelbetOddsForDisplay,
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
  const [showMarkets, setShowMarkets] = React.useState(false);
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

  // Melbet odds only — no fair-odds fallback exists anymore: a market
  // with no Melbet price has no display odd and cannot enter the slip.
  const getOddsForMarket = (marketKey: string) =>
    resolveMelbetOddsForDisplay(marketKey, fixture.marketOdds);

  const hasMelbetOddsFor = (marketKey: string): boolean => {
    const odd = extractMelbetOddFromScraped(marketKey, fixture.marketOdds);
    return odd !== undefined && odd > 1.01;
  };

  const handleAddBet = (e: React.MouseEvent, marketKey: string, marketName: string) => {
    e.stopPropagation();
    if (!canBet || !onAddSelection) return;
    const { odds, isMelbet } = getOddsForMarket(marketKey);
    // Fail closed: without a real Melbet odd nothing enters the slip.
    // (Buttons are disabled in that case too; this is the backstop.)
    if (!isMelbet || odds === undefined) return;
    onAddSelection({
      fixtureId: fixture.id,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      leagueName: fixture.leagueName || fixture.stage || 'League',
      marketKey,
      marketName,
      odds,
      // Best-pick fix 1: only real Melbet odds enter the slip (see App.handleToggleSelection).
      isMelbet,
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
  // Best-pick fix 1: the pick row is only tappable when Melbet has a price
  // for it; otherwise the row stays visible but disabled (see below).
  const pickHasMelbetOdds = Boolean(pick && hasMelbetOddsFor(pickKey));

  const cardAriaLabel = pick
    ? `${fixture.homeTeam} vs ${fixture.awayTeam}, pick ${pick.label}, ${pick.probabilityFormatted}`
    : `${fixture.homeTeam} vs ${fixture.awayTeam}`;
  const steamSignal = fixture.prediction?.tacticalContext?.steamSignal;
  const hasSteam = Boolean(steamSignal?.isConfirmedEdge);

  const renderMarketButton = (
    marketKey: string,
    shortLabel: string,
    fullLabel: string,
    pct: number,
    favoured: boolean,
    isDrawButton = false,
  ) => {
    const selected = isSel(marketKey);
    if (!canBet) {
      return (
        <span
          key={marketKey}
          className="flex-1 min-h-[2.25rem] px-2 flex items-center justify-center gap-1.5 text-sm font-semibold text-theme-main"
        >
          <span className="text-theme-dim font-medium">{shortLabel}</span>
          <span className="tabular-nums">{pct.toFixed(0)}%</span>
        </span>
      );
    }
    // Best-pick fix 1: visibly disabled (not removed) when Melbet has no
    // price for this market — a market with no Melbet price has no odds.
    const hasMelbetOdds = hasMelbetOddsFor(marketKey);
    return (
      <button
        key={marketKey}
        type="button"
        aria-pressed={selected}
        disabled={!hasMelbetOdds}
        onClick={(e) => handleAddBet(e, marketKey, fullLabel)}
        title={hasMelbetOdds ? `Tap to add ${fullLabel} to Bet Builder` : `No Melbet odds for ${fullLabel}`}
        className={`flex-1 min-h-[2.25rem] px-2 flex items-center justify-center gap-1.5 text-sm cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-theme-accent disabled:opacity-50 disabled:cursor-not-allowed ${
          selected
            ? 'bg-theme-primary text-theme-primary-text font-bold'
            : favoured
            ? isDrawButton
              ? 'bg-amber-500/12 text-theme-warning font-semibold hover:bg-amber-500/20'
              : 'bg-theme-primary-subtle/70 text-theme-primary font-semibold hover:bg-theme-primary/20'
            : 'bg-transparent text-theme-sub font-medium hover:bg-theme-subtle hover:text-theme-main'
        }`}
      >
        <span className={selected ? 'opacity-85' : 'text-theme-dim'}>{shortLabel}</span>
        <span className="font-semibold tabular-nums">{pct.toFixed(0)}%</span>
      </button>
    );
  };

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
      aria-label={cardAriaLabel}
      onClick={() => onSelectDetail(fixture)}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelectDetail(fixture);
        }
      }}
      className="list-item-contain p-3.5 flex flex-col gap-2"
    >
      {/* Signal 1 — league · time, one line */}
      <div className="flex items-center gap-1.5 text-xs text-theme-dim truncate">
        <span className="font-medium text-theme-sub truncate">
          {fixture.stage || fixture.leagueName}
        </span>
        <span aria-hidden="true" className="shrink-0">·</span>
        {fixture.status === 'LIVE' ? (
          <span className="inline-flex items-center gap-1 text-xs font-semibold text-theme-live whitespace-nowrap shrink-0 tabular-nums">
            <span className="w-1.5 h-1.5 rounded-full bg-theme-live animate-pulse" />
            <span>{fixture.minute ? `${fixture.minute}'` : 'Live'}</span>
          </span>
        ) : fixture.status === 'FINISHED' ? (
          <span className="text-xs font-medium whitespace-nowrap shrink-0">FT</span>
        ) : (
          <span className="font-normal tabular-nums whitespace-nowrap shrink-0 text-theme-dim">
            {localDate}
          </span>
        )}
      </div>

      {/* Signal 2 — teams + score, one responsive row on all sizes */}
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <TeamAvatar src={fixture.homeBadge} name={fixture.homeTeam} size="sm" />
          <TeamName
            name={fixture.homeTeam}
            badge={fixture.homeBadge}
            leagueCode={fixture.league}
            leagueName={fixture.leagueName || fixture.stage}
            fixtureId={fixture.id}
            disabled
            className="min-w-0 block text-sm font-semibold text-theme-main truncate leading-snug"
            title={fixture.homeTeam}
          />
        </div>

        <div className="shrink-0 tabular-nums text-center">
          {fixture.score && fixture.score.home !== undefined ? (
            <span className={`text-base font-bold leading-none whitespace-nowrap ${fixture.status === 'LIVE' ? 'text-theme-live' : 'text-theme-main'}`}>
              {fixture.score.home} - {fixture.score.away}
            </span>
          ) : (
            <span className="text-sm font-semibold text-theme-sub whitespace-nowrap leading-none">
              {localTime}
            </span>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 min-w-0">
          <TeamName
            name={fixture.awayTeam}
            badge={fixture.awayBadge}
            leagueCode={fixture.league}
            leagueName={fixture.leagueName || fixture.stage}
            fixtureId={fixture.id}
            disabled
            className="min-w-0 block text-sm font-semibold text-theme-main truncate leading-snug text-right"
            title={fixture.awayTeam}
          />
          <TeamAvatar src={fixture.awayBadge} name={fixture.awayTeam} size="sm" />
        </div>
      </div>

      {/* Signal 3 — the model's pick, one full-width soft-tinted row */}
      {hasPred && pick && !isSkipPick ? (
        canBet ? (
          pickHasMelbetOdds ? (
          <button
            type="button"
            aria-pressed={isPickSelected}
            onClick={(e) => handleAddBet(e, pickKey, pick.label)}
            title={`Tap to add ${pick.label} to Bet Builder`}
            className={`w-full min-h-[2.25rem] px-3 rounded-lg flex items-center justify-between gap-2 cursor-pointer touch-manipulation transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent disabled:opacity-50 disabled:cursor-not-allowed ${
              isPickSelected
                ? 'bg-theme-primary text-theme-primary-text'
                : 'bg-theme-primary-subtle/60 text-theme-main hover:bg-theme-primary-subtle'
            }`}
          >
            <span className="flex items-center gap-2 min-w-0">
              <span className={`font-semibold truncate text-sm ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-model-pick'}`}>
                {pick.label}
              </span>
              {convictionLabel && (
                <span
                  className={`inline-flex items-center gap-1 shrink-0 text-xs ${isPickSelected ? 'text-theme-primary-text/85' : convictionLabel.cls}`}
                  title={convictionReason || undefined}
                >
                  <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-current" />
                  {convictionLabel.text}
                </span>
              )}
              {hasSteam && (
                <span
                  title={steamSignal?.description}
                  aria-label="Steam signal"
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${isPickSelected ? 'bg-theme-primary-text/85' : 'bg-theme-primary'}`}
                />
              )}
            </span>
            <span className={`text-sm font-semibold shrink-0 tabular-nums ${isPickSelected ? 'text-theme-primary-text' : 'text-theme-main'}`}>
              {pick.probabilityFormatted}
            </span>
          </button>
          ) : (
            <button
              type="button"
              disabled
              title={`No Melbet odds for ${pick.label}`}
              aria-label={`${pick.label} — no Melbet odds, cannot add to slip`}
              className="w-full min-h-[2.25rem] px-3 rounded-lg flex items-center justify-between gap-2 cursor-not-allowed opacity-60 bg-theme-primary-subtle/60 text-theme-main"
            >
              <span className="flex items-center gap-2 min-w-0">
                <span className="font-semibold truncate text-sm text-theme-model-pick">
                  {pick.label}
                </span>
              </span>
              <span className="text-xs font-medium shrink-0 text-theme-dim">
                No Melbet odds
              </span>
            </button>
          )
        ) : (
          <div className="w-full min-h-[2.25rem] px-3 rounded-lg bg-theme-primary-subtle/60 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 min-w-0">
              <span className="font-semibold truncate text-sm text-theme-model-pick">
                {pick.label}
              </span>
              {convictionLabel && (
                <span
                  className={`inline-flex items-center gap-1 shrink-0 text-xs ${convictionLabel.cls}`}
                  title={convictionReason || undefined}
                >
                  <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-current" />
                  {convictionLabel.text}
                </span>
              )}
              {hasSteam && (
                <span
                  title={steamSignal?.description}
                  aria-label="Steam signal"
                  className="w-1.5 h-1.5 rounded-full shrink-0 bg-theme-primary"
                />
              )}
            </span>
            <span className="text-sm font-semibold shrink-0 tabular-nums text-theme-main">
              {pick.probabilityFormatted}
            </span>
          </div>
        )
      ) : hasPred && pick && isSkipPick ? (
        <div
          className="w-full min-h-[2.25rem] px-3 rounded-lg bg-theme-subtle/60 flex items-center gap-2 text-sm text-theme-dim"
          title={convictionReason || 'Coin-flip / low-conviction match — no bet recommended'}
        >
          <span className="font-semibold text-theme-main truncate">{pick.label}</span>
          <span className="inline-flex items-center gap-1 shrink-0 text-xs text-theme-dim font-medium">
            <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-current" />
            Skip
          </span>
          <span className="ml-auto font-semibold shrink-0 tabular-nums">
            {pick.probabilityFormatted}
          </span>
        </div>
      ) : (
        <div className="text-sm font-normal text-theme-dim">
          {hasPred ? 'Skip · No actionable pick' : 'Unpredicted'}
        </div>
      )}

      {/* All markets — collapsed by default */}
      {hasPred && (
        <div>
          <button
            type="button"
            aria-expanded={showMarkets}
            aria-controls={`fixture-markets-${fixture.id}`}
            onClick={(e) => {
              e.stopPropagation();
              setShowMarkets((v) => !v);
            }}
            className="w-full min-h-9 px-1 flex items-center justify-between gap-2 text-xs font-medium text-theme-sub hover:text-theme-main cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
          >
            <span>All markets</span>
            <ChevronDown
              className={`w-4 h-4 shrink-0 transition-transform duration-200 ${showMarkets ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
          {showMarkets && (
            <div id={`fixture-markets-${fixture.id}`} className="space-y-1.5">
              <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued">
                {renderMarketButton('HOME_WIN', '1', `${fixture.homeTeam} Win`, homePct, homePct >= 50)}
                {renderMarketButton('DRAW', 'X', 'Draw', drawPct, drawPct >= 35, true)}
                {renderMarketButton('AWAY_WIN', '2', `${fixture.awayTeam} Win`, awayPct, awayPct >= 50)}
              </div>
              <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued">
                {renderMarketButton('OVER_25', 'Over 2.5', 'Over 2.5 Goals', over25Pct, over25Pct >= 50)}
                {renderMarketButton('UNDER_25', 'Under 2.5', 'Under 2.5 Goals', under25Pct, under25Pct > 50)}
              </div>
              <div className="flex items-stretch rounded-lg border border-theme-subdued overflow-hidden divide-x divide-theme-subdued">
                {renderMarketButton('BTTS_YES', 'BTTS Yes', 'Both Teams To Score (Yes)', bttsYesPct, bttsYesPct >= 50)}
                {renderMarketButton('BTTS_NO', 'BTTS No', 'Both Teams To Score (No)', bttsNoPct, bttsNoPct > 50)}
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
});
