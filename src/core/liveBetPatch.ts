import type { LiveScore } from '../providers/types.js';
import type { SlipBet } from './types.js';

/**
 * Patch placed bets in place from one live-scores delta — no server fetch.
 *
 * The betslip used to run its own 10 s full `getBets()` poll on top of the
 * app's live-scores and live-predictions intervals, even while the Bets tab
 * was only mounted-but-hidden. Now the single app-owned live loop fetches
 * live scores once, and this pure function applies that delta to the bets
 * already on screen (score / minute / match status per live leg).
 *
 * Returns the same array reference when nothing changed, so callers can
 * skip re-rendering. `finishedChanged` is true when a leg moved LIVE →
 * FINISHED — the caller then does ONE silent `getBets()` so the server can
 * settle the bet (WON/LOST), instead of polling for it every 10 s.
 */
export function patchBetsWithLiveScores(
  bets: SlipBet[],
  scores: LiveScore[]
): { bets: SlipBet[]; finishedChanged: boolean } {
  if (bets.length === 0 || scores.length === 0) {
    return { bets, finishedChanged: false };
  }
  const byFixture = new Map<string, LiveScore>();
  for (const s of scores) {
    if (s.fixtureId && !byFixture.has(s.fixtureId)) byFixture.set(s.fixtureId, s);
  }
  let finishedChanged = false;
  let changed = false;
  const next = bets.map((bet) => {
    let betChanged = false;
    const selections = bet.selections.map((sel) => {
      const score = byFixture.get(sel.fixtureId);
      if (!score) return sel;
      const matchStatus: 'LIVE' | 'FINISHED' =
        score.status === 'FINISHED' ? 'FINISHED' : 'LIVE';
      if (
        sel.matchStatus === matchStatus &&
        sel.minute === score.minute &&
        sel.score?.home === score.homeScore &&
        sel.score?.away === score.awayScore
      ) {
        return sel;
      }
      if (sel.matchStatus === 'LIVE' && matchStatus === 'FINISHED') {
        finishedChanged = true;
      }
      betChanged = true;
      return {
        ...sel,
        matchStatus,
        minute: score.minute,
        score: { home: score.homeScore, away: score.awayScore },
      };
    });
    if (!betChanged) return bet;
    changed = true;
    return { ...bet, selections };
  });
  return { bets: changed ? next : bets, finishedChanged };
}
