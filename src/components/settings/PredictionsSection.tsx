import React, { useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  RefreshCw,
  Search,
  TrendingUp,
} from 'lucide-react';
import { LeagueVolatilityRecord } from '../../core/types.js';
import { KNOWN_VOLATILE_LEAGUES } from '../../core/volatileLeagues.js';
import { Button, ConfirmModal, Input, SegmentedTabs, Select } from '../ui/index.js';
import {
  SettingsRow,
  SettingsSection,
  SettingsToggle,
} from './SettingsPrimitives.js';

export interface PredictionsSectionProps {
  isAdmin: boolean;
  isLoadDataActive: boolean;
  isSqliteActive: boolean;
  isOperating: boolean;
  storedPredictionsCount: number | string;
  upcomingCount: number | string;
  resetCalcData: boolean;
  setResetCalcData: (val: boolean) => void;
  isConfirmingCalc: boolean;
  setIsConfirmingCalc: (val: boolean) => void;
  onCalculatePredictions: () => void;
  excludeVolatileLeaguesLocal: boolean;
  onToggleExcludeVolatile: (enabled: boolean) => void;
  volatileLeaguesSearch: string;
  setVolatileLeaguesSearch: (val: string) => void;
  leagueVolatilities: LeagueVolatilityRecord[];
  isLoadingVolatility: boolean;
  isCalibratingVolatility: boolean;
  volatilityMessage: string | null;
  onCalibrateVolatility: () => void;
  volatilitySearch: string;
  setVolatilitySearch: (val: string) => void;
  volatilityTierFilter: 'ALL' | 'HIGH' | 'STANDARD';
  setVolatilityTierFilter: (val: 'ALL' | 'HIGH' | 'STANDARD') => void;
  exportSort: 'default' | 'desc' | 'asc';
  setExportSort: (val: 'default' | 'desc' | 'asc') => void;
  isExporting: boolean;
  onExportPredictions: () => void;
}

export const PredictionsSection: React.FC<PredictionsSectionProps> = ({
  isAdmin,
  isLoadDataActive,
  isSqliteActive,
  isOperating,
  storedPredictionsCount,
  upcomingCount,
  resetCalcData,
  setResetCalcData,
  isConfirmingCalc,
  setIsConfirmingCalc,
  onCalculatePredictions,
  excludeVolatileLeaguesLocal,
  onToggleExcludeVolatile,
  volatileLeaguesSearch,
  setVolatileLeaguesSearch,
  leagueVolatilities,
  isLoadingVolatility,
  isCalibratingVolatility,
  volatilityMessage,
  onCalibrateVolatility,
  volatilitySearch,
  setVolatilitySearch,
  volatilityTierFilter,
  setVolatilityTierFilter,
  exportSort,
  setExportSort,
  isExporting,
  onExportPredictions,
}) => {
  const [showKnownVolatileList, setShowKnownVolatileList] = useState(false);

  const filteredVolatileLeagues = KNOWN_VOLATILE_LEAGUES.filter((l) => {
    if (!volatileLeaguesSearch.trim()) return true;
    const q = volatileLeaguesSearch.trim().toLowerCase();
    return (
      l.name.toLowerCase().includes(q) ||
      l.country.toLowerCase().includes(q) ||
      l.code.toLowerCase().includes(q)
    );
  });

  const filteredVolatilities = leagueVolatilities.filter((r) => {
    if (volatilityTierFilter === 'HIGH' && r.volatility_coefficient <= 1.05) return false;
    if (volatilityTierFilter === 'STANDARD' && r.volatility_coefficient > 1.05) return false;
    if (volatilitySearch.trim()) {
      const q = volatilitySearch.trim().toLowerCase();
      return (
        r.league_name.toLowerCase().includes(q) ||
        r.league_id.toLowerCase().includes(q)
      );
    }
    return true;
  });

  return (
    <div className="space-y-6">
      <SettingsSection
        title="Engine & Export"
        description="Recompute model probabilities across upcoming fixtures or export all markets."
      >
        {isAdmin && (
          <SettingsRow
            icon={<TrendingUp className="w-4 h-4" />}
            label="Calculate Predictions"
            meta={
              <span className="text-xs text-theme-dim tabular-nums">
                {storedPredictionsCount} stored · {upcomingCount} upcoming
              </span>
            }
            description={
              !isLoadDataActive
                ? 'Enable Load Data in Data & Storage to run calculations.'
                : 'Updates probabilities for upcoming fixtures across active leagues.'
            }
            control={
              <Button
                id="update-upcoming-predictions-btn"
                variant="primary"
                size="sm"
                onClick={() => setIsConfirmingCalc(true)}
                disabled={!isLoadDataActive || isOperating}
              >
                Calculate
              </Button>
            }
          />
        )}

        <SettingsRow
          icon={<Download className="w-4 h-4" />}
          label="Export Predictions (JSON)"
          description="Download all computed fixture markets ordered by date or probability."
          control={
            <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
              <Select
                aria-label="Export sort order"
                value={exportSort}
                onChange={(e) => setExportSort(e.target.value as 'default' | 'desc' | 'asc')}
                surface="subtle"
                selectSize="sm"
                containerClassName="min-w-[10.5rem]"
                options={[
                  { value: 'default', label: 'Default Date Order' },
                  { value: 'desc', label: 'Highest Prob First' },
                  { value: 'asc', label: 'Lowest Prob First' },
                ]}
              />
              <Button
                id="export-predictions-json-btn"
                variant="secondary"
                size="sm"
                onClick={onExportPredictions}
                disabled={!isLoadDataActive || isExporting || isOperating}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>{isExporting ? 'Exporting...' : 'Export JSON'}</span>
              </Button>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        title="League Volatility & Exclusions"
        description="Manage feed exclusions for high-parity leagues and calibrate empirical V_L coefficients."
        action={
          isAdmin ? (
            <Button
              id="calibrate-volatility-btn"
              variant="secondary"
              size="xs"
              onClick={onCalibrateVolatility}
              disabled={!isLoadDataActive || isCalibratingVolatility || isOperating}
            >
              <RefreshCw
                className={`w-3 h-3 shrink-0 ${isCalibratingVolatility ? 'animate-spin' : ''}`}
              />
              <span>{isCalibratingVolatility ? 'Calibrating...' : 'Calibrate V_L'}</span>
            </Button>
          ) : undefined
        }
      >
        <SettingsRow
          label="Hide Volatile Leagues in Feeds"
          description="Display filter only — all senior leagues remain scraped and predicted, while Featured Tips gates dynamically."
          control={
            isAdmin ? (
              <SettingsToggle
                id="toggle-exclude-volatile-btn"
                checked={excludeVolatileLeaguesLocal}
                onChange={onToggleExcludeVolatile}
                label="Hide volatile leagues from default fixture feeds"
                stateLabel={excludeVolatileLeaguesLocal ? 'Hidden' : 'Shown'}
              />
            ) : (
              <span
                className={`text-xs font-medium ${
                  excludeVolatileLeaguesLocal ? 'text-theme-primary' : 'text-theme-warning'
                }`}
              >
                {excludeVolatileLeaguesLocal ? 'Hidden' : 'Shown'}
              </span>
            )
          }
        >
          <div>
            <button
              type="button"
              onClick={() => setShowKnownVolatileList((prev) => !prev)}
              className="inline-flex items-center gap-1 text-xs font-medium text-theme-sub hover:text-theme-main transition-colors cursor-pointer"
            >
              <span>
                {showKnownVolatileList ? 'Hide' : 'View'} known volatile leagues (
                {KNOWN_VOLATILE_LEAGUES.length})
              </span>
              {showKnownVolatileList ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>

            {showKnownVolatileList && (
              <div className="mt-2.5 rounded-xl border border-theme-subdued overflow-hidden">
                <div className="p-2.5 border-b border-theme-subdued bg-theme-bg/40">
                  <Input
                    placeholder="Filter by league, country, or code..."
                    value={volatileLeaguesSearch}
                    onChange={(e) => setVolatileLeaguesSearch(e.target.value)}
                    leftIcon={<Search className="w-3.5 h-3.5" />}
                    onClear={() => setVolatileLeaguesSearch('')}
                    inputSize="sm"
                    surface="subtle"
                  />
                </div>
                <div className="max-h-52 overflow-y-auto divide-y divide-[var(--border-subdued)]">
                  {filteredVolatileLeagues.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-theme-dim">
                      No matching leagues.
                    </div>
                  ) : (
                    filteredVolatileLeagues.map((l) => (
                      <div
                        key={l.id}
                        className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-medium text-theme-main">{l.name}</span>
                          <span className="text-theme-dim ml-1.5 tabular-nums">
                            {l.country} · {l.code} · ~{(l.typicalVl ?? 0).toFixed(2)}x
                          </span>
                        </div>
                        <span
                          className={`text-2xs font-medium shrink-0 ${
                            excludeVolatileLeaguesLocal
                              ? 'text-theme-success'
                              : 'text-theme-warning'
                          }`}
                        >
                          {excludeVolatileLeaguesLocal ? 'Excluded' : 'Included'}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </SettingsRow>

        <div className="px-4 py-3 sm:px-5 space-y-2.5">
          {volatilityMessage && (
            <div className="text-xs font-medium text-theme-primary py-1.5 border-b border-theme-subdued tabular-nums">
              {volatilityMessage}
            </div>
          )}
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="flex-1 min-w-0">
              <Input
                placeholder="Search calibrated leagues..."
                value={volatilitySearch}
                onChange={(e) => setVolatilitySearch(e.target.value)}
                leftIcon={<Search className="w-3.5 h-3.5" />}
                onClear={() => setVolatilitySearch('')}
                inputSize="sm"
                surface="subtle"
              />
            </div>
            <SegmentedTabs<'ALL' | 'HIGH' | 'STANDARD'>
              items={[
                { id: 'ALL', label: 'All', count: leagueVolatilities.length },
                { id: 'HIGH', label: 'High (>1.05)' },
                { id: 'STANDARD', label: 'Standard' },
              ]}
              value={volatilityTierFilter}
              onChange={setVolatilityTierFilter}
              variant="subtle"
              size="xs"
              ariaLabel="Volatility tier filter"
            />
          </div>
        </div>

        {isLoadingVolatility ? (
          <div className="px-4 py-6 sm:px-5 text-xs text-theme-dim">
            Loading volatility calibration table...
          </div>
        ) : leagueVolatilities.length > 0 ? (
          <>
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-left text-xs tabular-nums">
                <thead className="sticky top-0 bg-theme-card border-b border-theme-subdued text-2xs text-theme-dim z-10">
                  <tr>
                    <th className="px-4 sm:px-5 py-2 font-medium">League</th>
                    <th className="px-2 py-2 font-medium text-right">Matches</th>
                    <th className="px-2 py-2 font-medium text-right">Log-Loss</th>
                    <th className="px-2 py-2 font-medium text-right">Elo IQR</th>
                    <th className="px-4 sm:px-5 py-2 font-medium text-right">V_L</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subdued)]">
                  {filteredVolatilities.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-xs text-theme-dim">
                        No leagues match this filter.
                      </td>
                    </tr>
                  ) : (
                    filteredVolatilities.map((row) => (
                      <tr
                        key={row.league_id}
                        className="h-9 hover:bg-theme-subtle/50 transition-colors"
                      >
                        <td className="px-4 sm:px-5 py-2 font-medium text-theme-main max-w-[14rem] truncate">
                          {row.league_name}
                        </td>
                        <td className="px-2 py-2 text-right text-theme-sub">
                          {row.matches_evaluated}
                        </td>
                        <td className="px-2 py-2 text-right text-theme-sub">
                          {(row.historical_log_loss ?? 0).toFixed(3)}
                        </td>
                        <td className="px-2 py-2 text-right text-theme-sub">
                          {(row.elo_spread_iqr ?? 0).toFixed(0)}
                        </td>
                        <td className="px-4 sm:px-5 py-2 text-right font-semibold">
                          <span
                            className={
                              row.is_fallback
                                ? 'text-theme-dim'
                                : (row.volatility_coefficient ?? 1.0) > 1.05
                                ? 'text-theme-warning'
                                : 'text-theme-primary'
                            }
                          >
                            {(row.volatility_coefficient ?? 0).toFixed(2)}
                            {row.is_fallback ? '*' : ''}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <div className="px-4 sm:px-5 py-2 bg-theme-subtle/40 text-2xs text-theme-dim flex items-center justify-between gap-2 tabular-nums">
              <span>
                Showing {filteredVolatilities.length} of {leagueVolatilities.length} leagues
              </span>
              <span>* Fallback (N &lt; 100)</span>
            </div>
          </>
        ) : (
          <div className="px-4 py-6 sm:px-5 text-xs text-theme-dim">
            No volatility calibration records available yet.
          </div>
        )}
      </SettingsSection>

      <ConfirmModal
        isOpen={isConfirmingCalc}
        onClose={() => setIsConfirmingCalc(false)}
        onConfirm={onCalculatePredictions}
        title={resetCalcData ? 'Reset & Recalculate Predictions' : 'Calculate Upcoming Predictions'}
        subtitle={resetCalcData ? 'Clears stored predictions first' : undefined}
        variant={resetCalcData ? 'danger' : 'primary'}
        icon={
          resetCalcData ? (
            <AlertTriangle className="w-4 h-4 text-theme-danger" />
          ) : (
            <TrendingUp className="w-4 h-4 text-theme-primary" />
          )
        }
        confirmIcon={<TrendingUp className="w-3.5 h-3.5 shrink-0" />}
        confirmLabel={resetCalcData ? 'Reset & Calculate' : 'Calculate Predictions'}
        confirmDisabled={!isLoadDataActive || isOperating}
        message="Choose how prediction calculation should handle existing stored predictions:"
      >
        <fieldset className="space-y-2">
          <legend className="sr-only">Calculate Predictions mode</legend>

          <label
            htmlFor="calc-mode-update"
            className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs transition-colors cursor-pointer ${
              !resetCalcData
                ? 'border-theme-primary bg-theme-primary-subtle'
                : 'border-theme-subdued bg-theme-subtle/50 hover:bg-theme-subtle'
            }`}
          >
            <input
              id="calc-mode-update"
              type="radio"
              name="calc-predictions-mode"
              checked={!resetCalcData}
              onChange={() => setResetCalcData(false)}
              disabled={isOperating}
              className="mt-0.5 h-4 w-4 accent-[var(--accent-default)] shrink-0 cursor-pointer"
            />
            <span className="leading-relaxed">
              <span className="font-semibold text-theme-main block">
                Update upcoming &amp; keep history
              </span>
              <span className="text-theme-sub block mt-0.5">
                Recalculates probabilities for upcoming fixtures while preserving settled historical records.
              </span>
            </span>
          </label>

          <label
            htmlFor="calc-mode-reset"
            className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs transition-colors ${
              !isSqliteActive || isOperating
                ? 'opacity-50 pointer-events-none'
                : 'cursor-pointer'
            } ${
              resetCalcData
                ? 'border-theme-danger bg-rose-500/10'
                : 'border-theme-subdued bg-theme-subtle/50 hover:bg-theme-subtle'
            }`}
          >
            <input
              id="calc-mode-reset"
              type="radio"
              name="calc-predictions-mode"
              checked={resetCalcData}
              onChange={() => setResetCalcData(true)}
              disabled={!isSqliteActive || isOperating}
              className="mt-0.5 h-4 w-4 accent-[var(--status-danger)] shrink-0 cursor-pointer"
            />
            <span className="leading-relaxed">
              <span className="font-semibold text-theme-main inline-flex items-center gap-1.5">
                <span>Reset existing prediction data</span>
                <AlertTriangle className="w-3 h-3 text-theme-danger shrink-0" />
              </span>
              <span className="text-theme-sub block mt-0.5">
                Clears stored predictions and browser caches first, then recalculates from scratch.
              </span>
            </span>
          </label>
        </fieldset>
      </ConfirmModal>
    </div>
  );
};
