import React, { useState, useRef, useEffect } from 'react';
import { BetSelection, Fixture, SlipBet } from '../core/types.js';
import { generateUuid } from '../core/localDb.js';
import { EngineService } from '../services/engineService.js';
import { usePersistedState } from '../core/workspacePersistence.js';
import { formatBirr } from '../core/formatters.js';
import { Button, ConfirmModal, TeamName } from './ui/index.js';
import { Ticket, Trash2, ChevronUp, ChevronDown, CheckCircle2, X } from 'lucide-react';
import { toCanvas } from 'html-to-image';
import { getPosterMetrics, SocialPosterTemplate } from './SocialPosterTemplate.js';

interface BetSlipDrawerProps {
  selections: BetSelection[];
  onRemoveSelection: (fixtureId: string) => void;
  onClearSelections: () => void;
  onBetPlaced: () => void;
  onSelectDetail?: (fixture: Fixture) => void;
  showToast: (msg: string, type?: 'success' | 'info') => void;
  /** When provided, the drawer only renders while true. Defaults to true. */
  isOpen?: boolean;
  /** Hides the drawer (floating slip button reappears). Optional. */
  onClose?: () => void;
}

export const BetSlipDrawer: React.FC<BetSlipDrawerProps> = React.memo(({
  selections,
  onRemoveSelection,
  onClearSelections,
  onBetPlaced,
  onSelectDetail,
  showToast,
  isOpen = true,
  onClose,
}) => {
  const [isExpanded, setIsExpanded] = usePersistedState<boolean>('betslip.isExpanded', true);
  const [stake, setStake] = usePersistedState<string>('betslip.stake', '100');
  const [isPlacing, setIsPlacing] = useState<boolean>(false);
  const [isConfirmingClearAll, setIsConfirmingClearAll] = useState<boolean>(false);
  // Inline success state: shown instead of a toast alone after placing.
  const [placedBet, setPlacedBet] = useState<SlipBet | null>(null);
  const [isGeneratingPoster, setIsGeneratingPoster] = useState<boolean>(false);
  const [isPosterMounted, setIsPosterMounted] = useState<boolean>(false);
  const posterRef = useRef<HTMLDivElement>(null);
  const isUnmountedRef = useRef<boolean>(false);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
    };
  }, []);

  // Clear the success panel if the slip changes underneath it.
  useEffect(() => {
    setPlacedBet(null);
  }, [selections.length]);

  if (selections.length === 0 || !isOpen) return null;

  const totalOdds = selections.reduce((acc, s) => acc * Math.max(1.01, s.odds), 1.0);
  const numericStake = parseFloat(stake) || 0;
  const potentialWin = numericStake * totalOdds;

  const handlePlaceBet = async () => {
    if (numericStake <= 0) {
      showToast('Please enter a valid stake amount in Birr', 'info');
      return;
    }

    const bet: SlipBet = {
      id: generateUuid(),
      stake: numericStake,
      totalOdds: Number(totalOdds.toFixed(2)),
      potentialWin: Number(potentialWin.toFixed(2)),
      currency: 'Birr',
      status: 'PENDING',
      selections,
      placedAt: new Date().toISOString(),
    };

    try {
      setIsPlacing(true);
      const res = await EngineService.saveBet(bet);
      if (res.success) {
        setPlacedBet(bet);
      } else {
        showToast(res.error || 'Failed to place bet', 'info');
      }
    } catch (err: any) {
      showToast(err?.message || 'Error placing bet', 'info');
    } finally {
      setIsPlacing(false);
    }
  };

  const handlePlacedDone = () => {
    setPlacedBet(null);
    // App refresh + "Bet Placed" overlay, then clear the slip (drawer unmounts).
    onBetPlaced();
    onClearSelections();
  };

  const formatShortPick = (marketKey: string, marketName: string): string => {
    const key = (marketKey || '').toUpperCase().trim();
    switch (key) {
      case 'HOME_WIN': return '1';
      case 'DRAW': return 'X';
      case 'AWAY_WIN': return '2';
      case 'DOUBLE_CHANCE_1X': return '1X';
      case 'DOUBLE_CHANCE_X2': return 'X2';
      case 'DOUBLE_CHANCE_12': return '12';
      case 'DNB_HOME': return '1 DNB';
      case 'DNB_AWAY': return '2 DNB';
      case 'OVER_05': return 'Over 0.5';
      case 'UNDER_05': return 'Under 0.5';
      case 'OVER_15': return 'Over 1.5';
      case 'UNDER_15': return 'Under 1.5';
      case 'OVER_25': return 'Over 2.5';
      case 'UNDER_25': return 'Under 2.5';
      case 'OVER_35': return 'Over 3.5';
      case 'UNDER_35': return 'Under 3.5';
      case 'OVER_45': return 'Over 4.5';
      case 'UNDER_45': return 'Under 4.5';
      case 'BTTS_YES': return 'GG';
      case 'BTTS_NO': return 'NG';
      case 'COMBO_1_OVER_15': return '1 & O1.5';
      case 'COMBO_2_OVER_15': return '2 & O1.5';
      case 'COMBO_1_OVER_25': return '1 & O2.5';
      case 'COMBO_2_OVER_25': return '2 & O2.5';
      case 'COMBO_1_OVER_35': return '1 & O3.5';
      case 'COMBO_2_OVER_35': return '2 & O3.5';
      case 'COMBO_1_UNDER_25': return '1 & U2.5';
      case 'COMBO_2_UNDER_25': return '2 & U2.5';
      case 'COMBO_1_UNDER_35': return '1 & U3.5';
      case 'COMBO_2_UNDER_35': return '2 & U3.5';
      case 'COMBO_X_UNDER_25': return 'X & U2.5';
      case 'COMBO_X_OVER_15': return 'X & O1.5';
      case 'COMBO_1_BTTS': return '1 & GG';
      case 'COMBO_2_BTTS': return '2 & GG';
      case 'COMBO_X_BTTS': return 'X & GG';
      case 'COMBO_1X_OVER_15': return '1X & O1.5';
      case 'COMBO_X2_OVER_15': return 'X2 & O1.5';
      case 'COMBO_12_OVER_15': return '12 & O1.5';
      case 'COMBO_1X_OVER_25': return '1X & O2.5';
      case 'COMBO_X2_OVER_25': return 'X2 & O2.5';
      case 'COMBO_12_OVER_25': return '12 & O2.5';
      case 'COMBO_1X_UNDER_25': return '1X & U2.5';
      case 'COMBO_X2_UNDER_25': return 'X2 & U2.5';
      case 'COMBO_1X_UNDER_35': return '1X & U3.5';
      case 'COMBO_X2_UNDER_35': return 'X2 & U3.5';
      case 'COMBO_12_UNDER_35': return '12 & U3.5';
      case 'COMBO_1X_BTTS': return '1X & GG';
      case 'COMBO_X2_BTTS': return 'X2 & GG';
      case 'COMBO_12_BTTS': return '12 & GG';
      case 'COMBO_BTTS_OVER_25': return 'GG & O2.5';
      case 'COMBO_BTTS_OVER_35': return 'GG & O3.5';
      case 'COMBO_BTTS_UNDER_35': return 'GG & U3.5';
      case 'COMBO_BTTS_NO_UNDER_25': return 'NG & U2.5';
      case 'HOME_OVER_05': return 'H O0.5';
      case 'HOME_UNDER_05': return 'H U0.5';
      case 'HOME_OVER_15': return 'H O1.5';
      case 'HOME_UNDER_15': return 'H U1.5';
      case 'HOME_OVER_25': return 'H O2.5';
      case 'HOME_UNDER_25': return 'H U2.5';
      case 'AWAY_OVER_05': return 'A O0.5';
      case 'AWAY_UNDER_05': return 'A U0.5';
      case 'AWAY_OVER_15': return 'A O1.5';
      case 'AWAY_UNDER_15': return 'A U1.5';
      case 'AWAY_OVER_25': return 'A O2.5';
      case 'AWAY_UNDER_25': return 'A U2.5';
      case 'HOME_CLEAN_SHEET': return 'H CS';
      case 'AWAY_CLEAN_SHEET': return 'A CS';
      case 'HOME_WIN_TO_NIL': return '1 & NG';
      case 'AWAY_WIN_TO_NIL': return '2 & NG';
      case 'HANDICAP_HOME_MINUS_1': return 'H (-1.5)';
      case 'HANDICAP_AWAY_MINUS_1': return 'A (-1.5)';
      case 'MULTIGOALS_1_3': return 'MG 1-3';
      case 'MULTIGOALS_2_4': return 'MG 2-4';
      case 'MULTIGOALS_2_5': return 'MG 2-5';
      default: {
        const csMatch = /^CORRECT_SCORE_(\d+)_(\d+)$/.exec(key);
        if (csMatch) return `CS ${csMatch[1]}-${csMatch[2]}`;
        break;
      }
    }

    const raw = (marketName || '').trim();
    const low = raw.toLowerCase();
    if (low === 'home win' || low === '1 (home win)' || low === 'home' || low === '1') return '1';
    if (low === 'away win' || low === '2 (away win)' || low === 'away' || low === '2') return '2';
    if (low === 'draw' || low === 'x (draw)' || low === 'x') return 'X';
    if (low.includes('(1x)') || low.startsWith('1x ') || low.includes('home or draw') || low.includes('home/draw')) return '1X';
    if (low.includes('(x2)') || low.startsWith('x2 ') || low.includes('draw or away') || low.includes('draw/away')) return 'X2';
    if (low.includes('(12)') || low.startsWith('12 ') || low.includes('home or away') || low.includes('home/away')) return '12';
    if (low === 'gg' || low.includes('btts yes') || low.includes('both teams to score (yes)') || low === 'both teams to score') return 'GG';
    if (low === 'ng' || low.includes('btts no') || low.includes('both teams to score (no)')) return 'NG';
    const ouMatch = raw.match(/(Over|Under)\s+(\d+(?:\.\d+)?)/i);
    if (ouMatch) {
      const side = ouMatch[1].charAt(0).toUpperCase() + ouMatch[1].slice(1).toLowerCase();
      return `${side} ${ouMatch[2]}`;
    }
    return raw.replace(/\s*Goals$/i, '').trim() || 'Pick';
  };

  const encodePosterBlob = (
    canvas: HTMLCanvasElement,
    mimeType: string,
    quality: number
  ): Promise<Blob | null> =>
    new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), mimeType, quality);
      } catch {
        resolve(null);
      }
    });

  const handleDownloadPoster = async () => {
    if (isGeneratingPoster || isPlacing) return;
    setIsGeneratingPoster(true);
    setIsPosterMounted(true);
    try {
      if (typeof document !== 'undefined' && 'fonts' in document && document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      }

      // Wait for React commit and paint so posterRef attaches reliably even under throttled frames
      for (let attempt = 0; attempt < 8; attempt++) {
        if (isUnmountedRef.current) return;
        await new Promise<void>((resolve) => setTimeout(resolve, attempt === 0 ? 120 : 40));
        if (posterRef.current && posterRef.current.isConnected) break;
      }

      const posterEl = posterRef.current;
      if (isUnmountedRef.current || !posterEl || !posterEl.isConnected) {
        return;
      }

      const exportWidth = 540;
      const pixelRatio = 2;
      const { minPosterHeightPx } = getPosterMetrics(selections.length);
      const exportHeight = Math.max(minPosterHeightPx, posterEl.scrollHeight || minPosterHeightPx);
      const exportOpts = {
        cacheBust: true,
        pixelRatio,
        width: exportWidth,
        height: exportHeight,
      };

      let canvas: HTMLCanvasElement;
      try {
        canvas = await toCanvas(posterEl, exportOpts);
      } catch {
        if (isUnmountedRef.current || !posterEl.isConnected) return;
        canvas = await toCanvas(posterEl, { ...exportOpts, skipFonts: true });
      }
      if (isUnmountedRef.current) return;

      // Compress crisp 2x (1080px wide) render to WebP (~75-88% smaller than PNG) with JPEG fallback
      let blob = await encodePosterBlob(canvas, 'image/webp', 0.82);
      let ext = 'webp';
      if (!blob || blob.type !== 'image/webp') {
        blob = await encodePosterBlob(canvas, 'image/jpeg', 0.86);
        ext = 'jpg';
      }

      const outW = canvas.width || exportWidth * pixelRatio;
      const outH = canvas.height || exportHeight * pixelRatio;

      if (blob) {
        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = `todays-top-${selections.length}-predictions-${Date.now()}.${ext}`;
        link.href = objectUrl;
        link.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
        const sizeKb = Math.max(1, Math.round(blob.size / 1024));
        showToast(`Social poster (${outW}×${outH} · ${sizeKb} KB) downloaded!`, 'success');
      } else {
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
        const link = document.createElement('a');
        link.download = `todays-top-${selections.length}-predictions-${Date.now()}.jpg`;
        link.href = dataUrl;
        link.click();
        showToast(`Social poster (${outW}×${outH}) downloaded!`, 'success');
      }
    } catch (err: any) {
      console.error('Failed to generate poster:', err);
      showToast('Failed to generate poster image', 'info');
    } finally {
      if (!isUnmountedRef.current) {
        setIsPosterMounted(false);
        setIsGeneratingPoster(false);
      }
    }
  };

  return (
    <>
      <aside
        aria-label="Bet slip builder tray"
        className="fixed bottom-[calc(env(safe-area-inset-bottom)+4.25rem)] lg:bottom-4 right-3 lg:right-4 z-50 w-[calc(100vw-1.5rem)] max-w-sm bg-theme-card border border-theme-subdued rounded-2xl shadow-theme-md overflow-hidden font-sans sheet-slide-enter"
      >
        {/* Header Bar */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setIsExpanded(!isExpanded)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setIsExpanded(!isExpanded);
            }
          }}
          className="min-h-[2.75rem] px-4 py-2.5 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2 cursor-pointer select-none"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Ticket className="w-4 h-4 text-theme-sub shrink-0" />
            <span className="font-semibold text-sm text-theme-main truncate">
              Bet Slip ({selections.length})
            </span>
            <span className="text-xs font-medium text-theme-dim shrink-0">
              · {selections.length > 1 ? `Combo (${selections.length}-Fold)` : 'Single'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-bold text-theme-primary tabular-nums">
              {totalOdds.toFixed(2)}x
            </span>
            {isExpanded ? <ChevronDown className="w-4 h-4 text-theme-sub" /> : <ChevronUp className="w-4 h-4 text-theme-sub" />}
            {onClose && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onClose(); }}
                className="w-8 h-8 -mr-1.5 rounded-lg hover:bg-theme-subtle text-theme-sub hover:text-theme-main flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
                aria-label="Close bet slip"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {isExpanded && placedBet ? (
          <div className="p-3.5 space-y-3 text-center" role="status">
            <CheckCircle2 className="w-8 h-8 text-theme-success mx-auto" aria-hidden="true" />
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-theme-main">Bet placed</h3>
              <p className="text-xs text-theme-sub">
                {placedBet.selections.length}{' '}
                {placedBet.selections.length === 1 ? 'leg' : 'legs'} ·{' '}
                <span className="font-semibold text-theme-main">
                  {placedBet.totalOdds.toFixed(2)}x
                </span>
              </p>
              <p className="text-xs text-theme-sub">
                Potential win{' '}
                <span className="font-bold text-theme-success">
                  {formatBirr(placedBet.potentialWin)}
                </span>
              </p>
            </div>
            <Button variant="primary" size="sm" fullWidth onClick={handlePlacedDone}>
              <span>Done</span>
            </Button>
          </div>
        ) : isExpanded ? (
          <div className="p-3.5 space-y-3 bg-transparent">
            <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[var(--border-subdued)]">
              <span className="text-xs font-medium text-theme-dim">
                Selected matches ({selections.length})
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsConfirmingClearAll(true);
                }}
                disabled={isPlacing || selections.length === 0}
                className="inline-flex items-center gap-1 text-xs font-medium text-theme-danger hover:opacity-80 disabled:opacity-40 transition-opacity cursor-pointer"
                aria-label="Clear all matches from Bet Builder"
              >
                <Trash2 className="w-3 h-3" />
                <span>Clear All</span>
              </button>
            </div>

            <div className="max-h-[13.75rem] overflow-y-auto space-y-2 pr-1 no-scrollbar divide-y divide-[var(--border-subdued)]">
              {selections.map((sel) => {
                const handleOpenMatchDetail = () => {
                  if (!onSelectDetail) return;
                  onSelectDetail({
                    id: sel.fixtureId,
                    providerId: 'FLASHSCORE',
                    league: sel.leagueName || '',
                    leagueName: sel.leagueName || 'Competition',
                    homeTeam: sel.homeTeam,
                    awayTeam: sel.awayTeam,
                    matchDate: sel.matchDate || '',
                    kickOffTime: sel.kickOffTime || 'TBD',
                    timestamp: sel.timestamp,
                    status: sel.matchStatus || 'SCHEDULED',
                    minute: sel.minute,
                    score: sel.score,
                  });
                };

                return (
                  <div key={sel.fixtureId} className="pt-2 first:pt-0 flex items-center justify-between gap-2 text-xs">
                    <div
                      role={onSelectDetail ? 'button' : undefined}
                      tabIndex={onSelectDetail ? 0 : undefined}
                      onClick={onSelectDetail ? handleOpenMatchDetail : undefined}
                      onKeyDown={
                        onSelectDetail
                          ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                handleOpenMatchDetail();
                              }
                            }
                          : undefined
                      }
                      title={onSelectDetail ? `View match details for ${sel.homeTeam} vs ${sel.awayTeam}` : undefined}
                      className={`min-w-0 flex-1 ${
                        onSelectDetail
                          ? 'cursor-pointer rounded-lg px-1.5 py-1 -mx-1.5 hover:bg-theme-subtle transition-colors group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent'
                          : ''
                      }`}
                    >
                      <div
                        className={`font-semibold text-theme-main truncate ${
                          onSelectDetail ? 'group-hover:text-theme-primary transition-colors' : ''
                        }`}
                      >
                        <TeamName
                          name={sel.homeTeam}
                          leagueName={sel.leagueName}
                          fixtureId={sel.fixtureId}
                          disabled
                        />{' '}
                        <span className="text-theme-sub font-normal">vs</span>{' '}
                        <TeamName
                          name={sel.awayTeam}
                          leagueName={sel.leagueName}
                          fixtureId={sel.fixtureId}
                          disabled
                        />
                      </div>
                      <div className="text-theme-primary font-medium">{sel.marketName}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="font-bold text-theme-main tabular-nums">{sel.odds.toFixed(2)}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveSelection(sel.fixtureId);
                        }}
                        className="text-theme-dim hover:text-theme-danger transition-colors p-1 cursor-pointer"
                        aria-label="Remove selection"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="pt-1 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-xs font-medium text-theme-sub shrink-0">Stake (Birr):</span>
                  {numericStake > 0 && (
                    <span className="text-2xs font-semibold text-theme-primary tabular-nums truncate">
                      ({formatBirr(numericStake, { short: true, trimZeroDecimals: true })})
                    </span>
                  )}
                </div>
                <div className="relative w-[8.125rem]">
                  <input
                    type="number"
                    min="1"
                    step="10"
                    value={stake}
                    onChange={(e) => setStake(e.target.value)}
                    className="w-full h-[2rem] px-2.5 bg-theme-subtle rounded-xl text-xs font-semibold text-theme-main text-right tabular-nums focus:outline-none focus:ring-2 focus:ring-theme-accent"
                    placeholder="100"
                    aria-label="Stake in Birr"
                  />
                </div>
              </div>

              <div className="grid grid-cols-4 gap-1.5 tabular-nums">
                {[50, 100, 250, 500].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setStake(String(preset))}
                    aria-pressed={numericStake === preset}
                    className={`h-[1.625rem] rounded-lg text-2xs font-semibold transition-colors cursor-pointer ${
                      numericStake === preset
                        ? 'bg-theme-primary text-theme-primary-text'
                        : 'bg-theme-subtle text-theme-sub hover:text-theme-main'
                    }`}
                  >
                    {formatBirr(preset, { decimals: 0, short: true })}
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between text-xs tabular-nums pt-1 border-t border-[var(--border-subdued)]">
                <span className="text-theme-sub font-medium">Total Odds:</span>
                <span className="font-bold text-sm text-theme-primary">
                  {totalOdds.toFixed(2)}x
                </span>
              </div>

              <div className="flex items-center justify-between text-xs tabular-nums">
                <span className="text-theme-sub font-medium">Potential Payout:</span>
                <span className="font-bold text-base text-theme-success">
                  {formatBirr(potentialWin)}
                </span>
              </div>

              <div className="space-y-1.5 pt-1">
                <div className="flex items-center gap-2">
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() => setIsConfirmingClearAll(true)}
                    disabled={isPlacing || isGeneratingPoster || selections.length === 0}
                    className="flex-1"
                  >
                    Clear All
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handlePlaceBet()}
                    disabled={isPlacing || isGeneratingPoster || selections.length === 0}
                    className="flex-1"
                  >
                    <span>{isPlacing ? 'Placing...' : 'Place Bet'}</span>
                  </Button>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  fullWidth
                  onClick={() => void handleDownloadPoster()}
                  disabled={isGeneratingPoster || isPlacing || selections.length === 0}
                  className="font-semibold cursor-pointer"
                >
                  <span>{isGeneratingPoster ? 'Generating Poster...' : 'Download Social Poster'}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </aside>

      {/* Hidden Theme-Synchronized Mobile-Share Social Poster Template (Mounted On-Demand Only) */}
      {isPosterMounted && (
        <SocialPosterTemplate
          posterRef={posterRef}
          selections={selections}
          totalOdds={totalOdds}
          formatShortPick={formatShortPick}
        />
      )}

      <ConfirmModal
        isOpen={isConfirmingClearAll}
        onClose={() => setIsConfirmingClearAll(false)}
        onConfirm={() => {
          setIsConfirmingClearAll(false);
          onClearSelections();
        }}
        title="Clear Bet Slip"
        variant="danger"
        confirmLabel="Clear All"
        message={`Remove all ${selections.length} selected ${selections.length === 1 ? 'match' : 'matches'} from your current bet builder?`}
      />
    </>
  );
});
