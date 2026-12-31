export type LeagueCode = string;

export interface HistoricalMatch {
  id: string;
  div: LeagueCode | string;
  season: string;
  matchDate: string;
  homeTeam: string;
  awayTeam: string;
  fthg: number; // Full Time Home Goals
  ftag: number; // Full Time Away Goals
  ftr: 'H' | 'D' | 'A'; // Full Time Result
  hthg?: number; // Half Time Home Goals
  htag?: number; // Half Time Away Goals
  hs?: number; // Home Shots
  asShots?: number; // Away Shots
  hst?: number; // Home Shots on Target
  ast?: number; // Away Shots on Target
  cornersHome?: number;
  cornersAway?: number;
  possessionHome?: number;
  possessionAway?: number;
  leagueName?: string;
}

export interface ScrapedMarketOdds {
  provider: 'MELBET';
  fetchedAt: string;
  melbetGameId?: number;
  homeOdds?: number;
  drawOdds?: number;
  awayOdds?: number;
  homeImpliedProb?: number;
  drawImpliedProb?: number;
  awayImpliedProb?: number;
  dc1XOdds?: number;
  dc12Odds?: number;
  dcX2Odds?: number;
  dc1XImpliedProb?: number;
  dcX2ImpliedProb?: number;
  dnbHomeOdds?: number;
  dnbAwayOdds?: number;
  over15Odds?: number;
  under15Odds?: number;
  over15ImpliedProb?: number;
  over25Odds?: number;
  under25Odds?: number;
  over25ImpliedProb?: number;
  under25ImpliedProb?: number;
  over35Odds?: number;
  under35Odds?: number;
  over35ImpliedProb?: number;
  over45Odds?: number;
  under45Odds?: number;
  bttsYesOdds?: number;
  bttsNoOdds?: number;
  bttsYesImpliedProb?: number;
  bttsNoImpliedProb?: number;
  marketOddsByKey?: Partial<Record<MarketKey, number>>;
  correctScores?: Record<string, number>;
  topCorrectScores?: Array<{
    score: string;
    odds: number;
    impliedProb: number;
  }>;
  openingHomeOdds?: number;
  openingDrawOdds?: number;
  openingAwayOdds?: number;
  openingOver25Odds?: number;
  oddsUpdatedAt?: string;
  /** #7 odds staleness: when this odds snapshot was captured (ISO). */
  oddsCapturedAt?: string;
  /** #7: last pre-kickoff odds (closing line) for CLV, captured at kickoff. */
  closingHomeOdds?: number;
  closingDrawOdds?: number;
  closingAwayOdds?: number;
  closingOver25Odds?: number;
  /** #7: age of the odds snapshot in minutes at prediction time. */
  oddsAgeMinutes?: number;
  steamDeltaHome?: number;
  steamDeltaOver25?: number;
}

export type MarketKey =
  | 'HOME_WIN'
  | 'DRAW'
  | 'AWAY_WIN'
  | 'DOUBLE_CHANCE_1X'
  | 'DOUBLE_CHANCE_X2'
  | 'DOUBLE_CHANCE_12'
  | 'DNB_HOME'
  | 'DNB_AWAY'
  | 'OVER_05'
  | 'UNDER_05'
  | 'OVER_15'
  | 'UNDER_15'
  | 'OVER_25'
  | 'UNDER_25'
  | 'OVER_35'
  | 'UNDER_35'
  | 'OVER_45'
  | 'UNDER_45'
  | 'BTTS_YES'
  | 'BTTS_NO'
  | 'COMBO_1_OVER_15'
  | 'COMBO_2_OVER_15'
  | 'COMBO_1_OVER_25'
  | 'COMBO_2_OVER_25'
  | 'COMBO_1_OVER_35'
  | 'COMBO_2_OVER_35'
  | 'COMBO_1_UNDER_25'
  | 'COMBO_2_UNDER_25'
  | 'COMBO_1_UNDER_35'
  | 'COMBO_2_UNDER_35'
  | 'COMBO_X_UNDER_25'
  | 'COMBO_X_OVER_15'
  | 'COMBO_X_BTTS'
  | 'COMBO_1X_OVER_15'
  | 'COMBO_X2_OVER_15'
  | 'COMBO_12_OVER_15'
  | 'COMBO_1X_OVER_25'
  | 'COMBO_X2_OVER_25'
  | 'COMBO_12_OVER_25'
  | 'COMBO_1X_UNDER_25'
  | 'COMBO_X2_UNDER_25'
  | 'COMBO_1X_UNDER_35'
  | 'COMBO_X2_UNDER_35'
  | 'COMBO_12_UNDER_35'
  | 'COMBO_1X_BTTS'
  | 'COMBO_X2_BTTS'
  | 'COMBO_12_BTTS'
  | 'COMBO_BTTS_OVER_25'
  | 'COMBO_BTTS_OVER_35'
  | 'COMBO_BTTS_UNDER_35'
  | 'COMBO_BTTS_NO_UNDER_25'
  | 'COMBO_1_BTTS'
  | 'COMBO_2_BTTS'
  | 'HOME_OVER_05'
  | 'HOME_UNDER_05'
  | 'HOME_OVER_15'
  | 'HOME_UNDER_15'
  | 'HOME_OVER_25'
  | 'HOME_UNDER_25'
  | 'AWAY_OVER_05'
  | 'AWAY_UNDER_05'
  | 'AWAY_OVER_15'
  | 'AWAY_UNDER_15'
  | 'AWAY_OVER_25'
  | 'AWAY_UNDER_25'
  | 'HOME_CLEAN_SHEET'
  | 'AWAY_CLEAN_SHEET'
  | 'HOME_WIN_TO_NIL'
  | 'AWAY_WIN_TO_NIL'
  | 'HANDICAP_HOME_MINUS_1'
  | 'HANDICAP_AWAY_MINUS_1'
  | 'MULTIGOALS_1_3'
  | 'MULTIGOALS_2_4'
  | 'MULTIGOALS_2_5';

export interface MarketOption {
  key: MarketKey;
  name: string;
  probability: number;
  isBanker: boolean;
  isMostLikely?: boolean;
  marketOdds?: number;
  evEdge?: number;
  minEvThreshold?: number;
  isPositiveEV?: boolean;
  kellyStakeFraction?: number;
}

export interface CorrectScoreProb {
  homeGoals: number;
  awayGoals: number;
  score: string;
  probability: number;
}

export interface HeadToHeadMatchRecord {
  date: string;
  homeTeam: string;
  awayTeam: string;
  score: string;
  winner: 'HOME' | 'AWAY' | 'DRAW';
  competition?: string;
}

export interface HeadToHeadMeasurement {
  parserVersion?: number;
  matchesCount: number;
  homeWins: number;
  draws: number;
  awayWins: number;
  homeGoalsAvg: number;
  awayGoalsAvg: number;
  h2hMultiplierHome: number;
  h2hMultiplierAway: number;
  h2hBttsCount?: number;
  h2hBttsTotal?: number;
  h2hBttsRate?: number;
  h2hBttsAdjustment?: number;
  recentH2H: HeadToHeadMatchRecord[];
  homeClub?: string;
  awayClub?: string;
  homeRecentMatches?: TeamFormMatch[];
  awayRecentMatches?: TeamFormMatch[];
}

export interface PredictionEngineMeasurements {
  h2h: HeadToHeadMeasurement;
}

export interface TeamFormMatch {
  date: string;
  opponent: string;
  isHome: boolean;
  goalsFor: number;
  goalsAgainst: number;
  result: 'W' | 'D' | 'L';
  competition?: string;
  shotsFor?: number;
  shotsAgainst?: number;
  shotsOnTargetFor?: number;
  shotsOnTargetAgainst?: number;
  cornersFor?: number;
  cornersAgainst?: number;
  possessionFor?: number;
  possessionAgainst?: number;
  shotThreatXG?: number;
  shotThreatXGA?: number;
  opponentStrength?: number;
  opponentElo?: number;
  opponentRank?: number;
  opponentFormScore?: number;
}

export interface TeamStatsSummary {
  teamName: string;
  homeAttack: number;
  homeDefense: number;
  awayAttack: number;
  awayDefense: number;
  recentForm: ('W' | 'D' | 'L')[];
  formScore: number; // 0.8 to 1.2 multiplier
  matchesPlayed: number;
  goalsScored: number;
  goalsConceded: number;
  avgGoalsScored: number;
  avgGoalsConceded: number;
  recentMatches: TeamFormMatch[];
  opponentAdjustedXG?: number;
  opponentAdjustedXGA?: number;
  teamStrengthRating?: number;
  eloRating?: number;
}

export interface TeamStrengthBreakdown {
  homeStrengthRating: number; // 0 - 100 overall CSF Index
  awayStrengthRating: number;
  formDominanceHome: number;
  formDominanceAway: number;
  tableMomentumHome: number;
  tableMomentumAway: number;
  shotEfficiencyHome: number;
  shotEfficiencyAway: number;
  venueModifierHome: number;
  venueModifierAway: number;
  strengthDifference: number;
  homeWinExpectancy: number;
  drawExpectancy: number;
  awayWinExpectancy: number;
  avgRecentOpponentStrengthHome?: number;
  avgRecentOpponentStrengthAway?: number;
  avgRecentOpponentFormHome?: number;
  avgRecentOpponentFormAway?: number;
  relativeScheduleDifficultyHome?: number;
  relativeScheduleDifficultyAway?: number;
  scheduleQualityResidualHome?: number;
  scheduleQualityResidualAway?: number;
  toughOpponentsCountHome?: number;
  toughOpponentsCountAway?: number;
  scheduleAdjustmentFactorHome?: number;
  scheduleAdjustmentFactorAway?: number;
  scheduleStrengthWinDelta?: number;
}

export interface TeamEloTrendPoint {
  matchIndex: number; // 1 (oldest in window) to N (most recent)
  date: string;
  opponent: string;
  isHome: boolean;
  goalsFor: number;
  goalsAgainst: number;
  result: 'W' | 'D' | 'L';
  eloBefore: number;
  eloAfter: number;
  eloDelta: number;
  opponentElo: number;
  opponentRank?: number;
}

export interface EloRatingBreakdown {
  homeElo: number;
  awayElo: number;
  eloDifference: number;
  homeAdvantageElo?: number;
  homeWinProbElo: number;
  drawProbElo: number;
  awayWinProbElo: number;
  homeEloTrend?: TeamEloTrendPoint[];
  awayEloTrend?: TeamEloTrendPoint[];
}

export interface XGBreakdown {
  homeRawXG: number;
  homeAdjustedXG: number;
  awayRawXG: number;
  awayAdjustedXG: number;
  opponentAdjustmentFactorHome: number;
  opponentAdjustmentFactorAway: number;
  homeRollingMatchesEvaluated: number;
  awayRollingMatchesEvaluated: number;
  avgRecentOpponentStrengthHome?: number;
  avgRecentOpponentStrengthAway?: number;
  avgRecentOpponentFormHome?: number;
  avgRecentOpponentFormAway?: number;
  currentOpponentStrengthHome?: number;
  currentOpponentStrengthAway?: number;
  relativeScheduleDifficultyHome?: number;
  relativeScheduleDifficultyAway?: number;
  scheduleQualityResidualHome?: number;
  scheduleQualityResidualAway?: number;
  scheduleAdjustmentFactorHome?: number;
  scheduleAdjustmentFactorAway?: number;
  shotThreatXGHome?: number;
  shotThreatXGAway?: number;
  shotTelemetryCoverageHome?: number;
  shotTelemetryCoverageAway?: number;
}

export interface TacticalContextBreakdown {
  restDaysHome: number;
  restDaysAway: number;
  restDifferential: number;
  fatigueAdjustmentHome: number;
  fatigueAdjustmentAway: number;
  tacticalNotes: string[];
  attackDeflatorHome?: number;
  defenseDeflatorHome?: number;
  attackDeflatorAway?: number;
  defenseDeflatorAway?: number;
  dynamicFatigueHome?: number;
  dynamicFatigueAway?: number;
  steamSignal?: {
    direction: 'HOME' | 'AWAY' | 'OVER' | 'UNDER' | 'NEUTRAL';
    magnitude: number;
    description: string;
    isConfirmedEdge: boolean;
  };
}

export type ConvictionTier = 'ELITE' | 'HIGH' | 'MEDIUM' | 'LOW' | 'SKIP';

export interface MostLikelyOutcome {
  selection: string;
  marketKey: MarketOption['key'];
  probability: number;
  commentary: string;
  convictionTier?: ConvictionTier;
  convictionScore?: number;
  effectiveMinDepth?: number;
  selectionReason?: string;
}

export interface DixonColesParams {
  rho: number;
  homeLambda: number;
  awayMu: number;
  tau00: number;
  tau10: number;
  tau01: number;
  tau11: number;
}

export interface MatchTacticalContextInput {
  restDaysHome?: number;
  restDaysAway?: number;
  recentMatchesHome?: TeamFormMatch[];
  recentMatchesAway?: TeamFormMatch[];
  information?: {
    category: string;
    value: string;
  }[];
  stage?: string;
  venue?: string;
  homeMissingCount?: number;
  awayMissingCount?: number;
}

export interface TeamStandingsSnapshot {
  rank: number;
  totalTeams: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
  ppg: number;
  gfPerGame: number;
  gaPerGame: number;
  gdPerGame: number;
  form?: ('W' | 'D' | 'L')[];
  zoneCode?: string;
  zoneLabel?: string;
  groupName?: string;
  reliabilityWeight: number;
}

export interface StandingsPredictionContext {
  leagueCode: string;
  leagueName: string;
  season?: string;
  groupName?: string;
  home?: TeamStandingsSnapshot;
  away?: TeamStandingsSnapshot;
  tableAvgGoalsPerGame: number;
  attackAnchorHome: number;
  defenseAnchorHome: number;
  attackAnchorAway: number;
  defenseAnchorAway: number;
  motivationMultiplierHome: number;
  motivationMultiplierAway: number;
  xgDeltaPercentHome?: number;
  xgDeltaPercentAway?: number;
  rankDiff?: number;
  pointsDiff?: number;
  ppgDiff?: number;
}

export interface LeagueVolatilityRecord {
  league_id: string;
  league_name: string;
  volatility_coefficient: number;
  historical_log_loss: number;
  elo_spread_iqr: number;
  matches_evaluated: number;
  temperature_alpha?: number;
  dixon_coles_rho?: number;
  is_fallback?: boolean;
  updated_at?: string;
}

export interface VolatilityCalibrationContext {
  leagueId: string;
  leagueName?: string;
  volatilityCoefficient: number;
  temperatureAlpha: number;
  temperature: number;
  effectiveEloKs: number[];
  effectivePriorWeight: number;
  monteCarloSigma: number;
  minEvThreshold: number;
  kellyFraction: number;
  dixonColesRho?: number;
  isFallback: boolean;
}

export type LeagueRuleTier =
  | 'TOP_DOMESTIC'
  | 'SECONDARY_DOMESTIC'
  | 'LOWER_NON_LEAGUE'
  | 'CUP_QUALIFIER'
  | 'INTERNATIONAL_FRIENDLY'
  | 'YOUTH_RESERVE'
  | 'WOMEN_SENIOR'
  | 'NOVELTY_SMALL_SIDED';

export interface LeagueRuleProfile {
  league_id: string;
  league_name: string;
  tier: LeagueRuleTier;
  tier_label: string;
  source: 'TIER_PRIOR' | 'EMPIRICAL_BLENDED';
  sample_size: number;
  settled_predictions_count: number;
  goal_scale: number;
  home_adv_scale: number;
  avg_goals_per_match: number;
  empirical_draw_rate: number;
  empirical_home_win_rate: number;
  one_x2_penalty: number;
  safe_market_boost: number;
  min_team_depth: number;
  min_actionable_prob: number;
  straight_1x2_min_prob: number;
  historical_hit_rate?: number;
  over_under_hit_rate?: number;
  over_under_goal_bias?: number;
  over_under_penalty?: number;
  over_under_min_prob?: number;
  dixon_coles_rho: number;
  volatility_coefficient: number;
  rule_notes: string[];
  updated_at?: string;
}

export interface LeagueRuleContext {
  leagueId: string;
  leagueName: string;
  tier: LeagueRuleTier;
  tierLabel: string;
  source: 'TIER_PRIOR' | 'EMPIRICAL_BLENDED';
  sampleSize: number;
  settledPredictionsCount: number;
  goalScale: number;
  homeAdvScale: number;
  avgGoalsPerMatch: number;
  empiricalDrawRate: number;
  empiricalHomeWinRate: number;
  oneX2Penalty: number;
  safeMarketBoost: number;
  minTeamDepth: number;
  minActionableProb: number;
  straight1X2MinProb: number;
  historicalHitRate?: number;
  overUnderHitRate?: number;
  overUnderGoalBias?: number;
  overUnderPenalty?: number;
  overUnderMinProb?: number;
  dixonColesRho: number;
  volatilityCoefficient: number;
  ruleNotes: string[];
}

export interface MonteCarloSimulationSummary {
  iterations: number;
  sigmaEffective: number;
  homeWinProb: number;
  drawProb: number;
  awayWinProb: number;
  over25Prob: number;
  bttsProb: number;
  homeGoalsP10: number;
  homeGoalsP50: number;
  homeGoalsP90: number;
  awayGoalsP10: number;
  awayGoalsP50: number;
  awayGoalsP90: number;
}

export interface ValueBetRecommendation {
  key: MarketKey;
  name: string;
  probability: number;
  marketOdds: number;
  evEdge: number;
  minEvRequired: number;
  kellyFraction: number;
}

export interface PoissonPrediction {
  homeXG: number;
  awayXG: number;
  homeWinProb: number;
  drawProb: number;
  awayWinProb: number;
  over15Prob: number;
  over25Prob: number;
  over35Prob: number;
  bttsProb: number;
  topCorrectScores: CorrectScoreProb[];
  homeAttackStrength: number;
  homeDefenseStrength: number;
  awayAttackStrength: number;
  awayDefenseStrength: number;
  homeFormMultiplier: number;
  awayFormMultiplier: number;
  probabilityMatrix: number[][]; // 6x6 score matrix
  measurements?: PredictionEngineMeasurements;
  modelType?: 'DIXON_COLES_EVIDENCE_BASED';
  teamStrength?: TeamStrengthBreakdown;
  eloRatings?: EloRatingBreakdown;
  xgBreakdown?: XGBreakdown;
  tacticalContext?: TacticalContextBreakdown;
  standingsContext?: StandingsPredictionContext;
  dixonColesParams?: DixonColesParams;
  mostLikelyOutcome?: MostLikelyOutcome;
  marketOdds?: ScrapedMarketOdds;
  volatilityContext?: VolatilityCalibrationContext;
  leagueRuleContext?: LeagueRuleContext;
  monteCarlo?: MonteCarloSimulationSummary;
  bestValueBet?: ValueBetRecommendation;
  calibrationApplied?: boolean;
  calibrationVersion?: string;
  /**
   * #1 — stats-only probabilities (no market odds blended in). EV, best
   * value and CLV must be computed from these, never from the blended
   * headline probabilities. statsProbabilityMatrix is the stats-only
   * scoreline matrix (same shape as probabilityMatrix).
   */
  statsHomeWinProb?: number;
  statsDrawProb?: number;
  statsAwayWinProb?: number;
  statsOver15Prob?: number;
  statsOver25Prob?: number;
  statsOver35Prob?: number;
  statsBttsProb?: number;
  statsProbabilityMatrix?: number[][];
  /** #1/#7 — market blend weight actually used, and odds snapshot age. */
  marketBlendWeight?: number;
  oddsCapturedAt?: string;
  oddsAgeMinutes?: number;
  /** #2 — MLE lambda/mu when the parallel Dixon–Coles MLE ran. */
  mleHomeLambda?: number;
  mleAwayMu?: number;
  /** Fix 6 (skipped matches) — prediction was emitted for a thin-data
   * fixture (both teams depth 2–5) with attack/defence strengths shrunk
   * toward the league average. Such predictions are capped at LOW
   * conviction and never enter featured accumulators. */
  thinDataShrunk?: boolean;
  /** Fix 7 (skipped matches) — consecutive runs this fixture failed the
   * 70% availability gate while an older prediction was kept stale.
   * Reset (absent) whenever a fresh prediction is computed. */
  gateFailStreak?: number;
  /** Fix 7 — true while the stored prediction is retained past a gate
   * failure instead of being deleted (first-strike keep). */
  stalePrediction?: boolean;
}

export interface TeamFormTrendSummary {
  results: ('W' | 'D' | 'L')[];
  points: number[];
  direction: 'UP' | 'DOWN' | 'FLAT';
  slope: number;
  label: 'Improving' | 'Declining' | 'Steady';
}

export interface Fixture {
  id: string;
  providerId: string;
  league: LeagueCode | string;
  leagueName: string;
  leagueUrl?: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  homeTeam: string;
  awayTeam: string;
  homeBadge?: string;
  awayBadge?: string;
  status: 'SCHEDULED' | 'TIMED' | 'LIVE' | 'FINISHED' | 'POSTPONED' | 'CANCELLED';
  prediction?: PoissonPrediction;
  markets?: MarketOption[];
  mostLikelyOutcome?: MostLikelyOutcome;
  homeStats?: TeamStatsSummary;
  awayStats?: TeamStatsSummary;
  score?: { home: number; away: number };
  minute?: number;
  measurements?: PredictionEngineMeasurements;
  stage?: string;
  resultDetails?: {
    regulationTime?: string;
    penalties?: string;
  };
  information?: {
    category: string;
    value: string;
  }[];
  statistics?: {
    category: string;
    homeValue?: string;
    awayValue?: string;
  }[];
  restDaysHome?: number;
  restDaysAway?: number;
  h2hMatches?: any[];
  homeParticipantId?: string;
  awayParticipantId?: string;
  flashscoreId?: string;
  completenessScore?: number;
  missingPillars?: string[];
  marketOdds?: ScrapedMarketOdds;
  hasPrediction?: boolean;
  authoritativePick?: {
    key: MarketOption['key'];
    type?: '1' | 'X' | '2' | 'O2.5' | 'U2.5' | 'BTTS_Y' | 'BTTS_N' | '1X' | 'X2' | 'COMBO' | 'MARKET';
    label: string;
    shortLabel?: string;
    probability: number;
    probabilityPercent: number;
    probabilityFormatted: string;
  };
  highestPick?: {
    key?: MarketOption['key'];
    type: '1' | 'X' | '2' | 'O2.5' | 'U2.5' | 'BTTS_Y' | 'BTTS_N' | '1X' | 'X2' | 'COMBO' | 'MARKET';
    label: string;
    shortLabel: string;
    probability: number;
    probabilityPercent: number;
    probabilityFormatted: string;
  };
  comboPick?: {
    key: MarketOption['key'];
    label: string;
    shortLabel: string;
    probability: number;
    probabilityPercent: number;
    probabilityFormatted: string;
  };
  dcPick?: {
    key: MarketOption['key'];
    label: string;
    shortLabel: string;
    probability: number;
    probabilityPercent: number;
    probabilityFormatted: string;
  };
  activeMarketPick?: {
    key: MarketOption['key'];
    label: string;
    shortLabel: string;
    probability: number;
    probabilityPercent: number;
    probabilityFormatted: string;
    category?: string;
  };
  probs?: {
    home: number;
    draw: number;
    away: number;
    over25: number;
    under25: number;
    bttsYes: number;
    bttsNo: number;
    tipProbMostLikely?: number;
    tipProbOverUnder?: number;
    tipProbBtts?: number;
    tipProb1X2?: number;
    tipProbCombo?: number;
    tipProbDoubleChance?: number;
  };
  formTrend?: {
    home?: TeamFormTrendSummary;
    away?: TeamFormTrendSummary;
  };
  popularityScore?: number;
}

export interface LeagueGroupDTO {
  leagueKey: string;
  leagueName: string;
  subDivision?: string;
  headerKey: string;
  popularityScore: number;
  latestDateTime: number;
  fixtureIds: string[];
}

export interface SqliteGateState {
  enabled: boolean;
  initialized: boolean;
  dbExists: boolean;
  dbPath: string;
  isDevPreview: boolean;
  blockedReason: 'NOT_STARTED_MANUALLY' | 'MISSING_DB_ON_PREVIEW' | null;
}

export interface ScrapingGateState {
  enabled: boolean;
  blockedReason: 'NOT_STARTED_MANUALLY' | null;
}

export interface FixturesQueryResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  sqliteGate?: SqliteGateState;
  provider: string;
  count: number;
  totalDatabaseCount: number;
  resolvedDateFilter: string;
  fixtures: Fixture[];
  groups: LeagueGroupDTO[];
}

export interface LiveFixturesResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  sqliteGate?: SqliteGateState;
  provider: string;
  count: number;
  fixtures: Fixture[];
  groups: LeagueGroupDTO[];
}

export interface FeaturedTipComboOptionDTO {
  market: MarketOption;
  odds: number;
  hasScrapedOdds: boolean;
  evEdge?: number;
  isPositiveEV?: boolean;
  kellyStakeFraction?: number;
}

export type AccumulatorRegime = 'TOTAL_ODDS' | 'VALUE_PRECISION' | 'PRECISION_90' | 'LEGACY';

export type FeaturedMarketTier = 'A' | 'B';

export type AccumulatorTier =
  | 'ODDS_4_8'
  | 'ODDS_8_20'
  | 'ODDS_20_50'
  | 'ODDS_50_100'
  | 'ODDS_100_300'
  | 'ODDS_300_600'
  | 'ODDS_600_1200'
  | 'ODDS_1200_PLUS'
  | 'SAFE_TREBLE'
  | 'FOLD_5'
  | 'FOLD_10'
  | 'FOLD_15'
  | 'FOLD_20'
  | 'SAFE_SINGLE'
  | 'SAFE_DOUBLE'
  | 'LOW'
  | 'MEDIUM'
  | 'MEGA'
  | 'MEGA_50_200'
  | 'MEGA_200_400'
  | 'MEGA_400_800'
  | 'MEGA_800_2000';

export const TOTAL_ODDS_ACCUMULATOR_TIERS: AccumulatorTier[] = [
  'ODDS_4_8',
  'ODDS_8_20',
  'ODDS_20_50',
  'ODDS_50_100',
  'ODDS_100_300',
  'ODDS_300_600',
  'ODDS_600_1200',
  'ODDS_1200_PLUS',
];

export const PRECISION_ACCUMULATOR_TIERS: AccumulatorTier[] = [
  'SAFE_TREBLE',
  'FOLD_5',
  'FOLD_10',
  'FOLD_15',
  'FOLD_20',
];

export const LEGACY_ACCUMULATOR_TIERS: AccumulatorTier[] = [
  'SAFE_SINGLE',
  'SAFE_DOUBLE',
  'LOW',
  'MEDIUM',
  'MEGA',
  'MEGA_50_200',
  'MEGA_200_400',
  'MEGA_400_800',
  'MEGA_800_2000',
];

export const ALL_ACCUMULATOR_TIERS: AccumulatorTier[] = [
  ...TOTAL_ODDS_ACCUMULATOR_TIERS,
  ...PRECISION_ACCUMULATOR_TIERS,
  ...LEGACY_ACCUMULATOR_TIERS,
];

export type FeaturedTipStatus = 'PENDING' | 'WON' | 'LOST' | 'VOID';

export interface FeaturedGateFunnel {
  evaluatedCount: number;
  rejectedDataQuality: number;
  rejectedUnprovenLeague: number;
  rejectedMarketTier: number;
  rejectedProbFloor: number;
  rejectedConsensusGap: number;
  rejectedOddsUnavailable: number;
  rejectedNegativeEv?: number;
  rejectedAdverseSteam?: number;
  rejectedCorrelationReuse?: number;
  passedCount: number;
  todayUpcomingCount?: number;
  over90DataCount?: number;
  over70ProbCount?: number;
  qualifiedPickCount?: number;
}

export interface FeaturedTipDTO {
  fixture: Fixture;
  market: MarketOption;
  odds: number;
  hasScrapedOdds: boolean;
  evEdge: number;
  impliedProb: number;
  deviggedMarketProb?: number;
  rawModelProb?: number;
  overround?: number;
  kellyStakeFraction: number;
  minEvRequired?: number;
  comboMarkets?: FeaturedTipComboOptionDTO[];
  leagueAccuracy?: number;
  leagueSettledMatches?: number;
  leagueWonMatches?: number;
  isHighestAccuracyLeague?: boolean;
  isTopWinningLeague?: boolean;
  topWinningRank?: number;
  isMostLosingLeague?: boolean;
  mostLosingRank?: number;
  leagueWinRate?: number;
  leagueLossRate?: number;
  convictionTier?: ConvictionTier;
  convictionScore?: number;
  steamDelta?: number;
  compositeScore?: number;
  tiers?: AccumulatorTier[];
  effectiveProb?: number;
  calibratedProb?: number;
  consensusGap?: number;
  completenessScore?: number;
  marketTier?: FeaturedMarketTier;
  regime?: AccumulatorRegime;
}

export interface FeaturedAccumulatorLegItem {
  legId: string;
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  league: string;
  leagueName: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  marketKey: MarketKey | string;
  marketName: string;
  modelProb: number;
  rawModelProb?: number;
  calibratedProb?: number;
  deviggedMarketProb?: number;
  overround?: number;
  melbetOdds: number;
  evEdge: number;
  kellyFraction: number;
  compositeScore: number;
  convictionTier?: ConvictionTier;
  leagueAccuracy?: number;
  steamDelta?: number;
  effectiveProb?: number;
  consensusGap?: number;
  completenessScore?: number;
  marketTier?: FeaturedMarketTier;
  reuseCount?: number;
  status: FeaturedTipStatus;
  homeScore?: number | null;
  awayScore?: number | null;
}

export interface FeaturedAccumulatorGroupDTO {
  id: string;
  batchDate: string;
  tier: AccumulatorTier;
  regime?: AccumulatorRegime;
  label: string;
  targetMinOdds: number;
  targetMaxOdds?: number;
  targetMinCombinedProb?: number;
  available: boolean;
  unavailableReason?: string;
  legCount: number;
  totalOdds: number;
  combinedProb: number;
  avgLegProb?: number;
  slipEv?: number;
  avgEvEdge: number;
  leagueCount?: number;
  marketFamilyCount?: number;
  marketMix?: Record<string, number>;
  recommendedStakeFraction: number;
  legs: FeaturedAccumulatorLegItem[];
  status: FeaturedTipStatus;
  wonLegs: number;
  lostLegs: number;
  voidLegs: number;
  effectiveSettledOdds?: number;
  settledReturnUnits?: number;
  createdAt?: string;
  settledAt?: string | null;
}

export interface FeaturedSlateDiagnostics {
  batchDate: string;
  dayRange?: string;
  dayRangeLabel?: string;
  regime?: AccumulatorRegime;
  targetSlipProbability?: number;
  minProbabilityRequired: number;
  minGroupOddsRequired: number;
  totalUpcomingWithMelbetOdds: number;
  qualifiedFixtureCount: number;
  maxAchievableCombinedOdds: number;
  isThinSlate: boolean;
  thinSlateMessage?: string;
  gateFunnel?: FeaturedGateFunnel;
}

export interface FeaturedTipLegRecord {
  id: string;
  batchDate: string;
  fixtureId: string;
  league: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  marketKey: MarketKey | string;
  marketName: string;
  modelProb: number;
  rawModelProb?: number;
  calibratedProb?: number;
  deviggedMarketProb?: number;
  overround?: number;
  melbetOdds: number;
  evEdge: number;
  kellyFraction: number;
  compositeScore: number;
  convictionTier?: ConvictionTier;
  convictionScore?: number;
  leagueAccuracy?: number;
  steamDelta?: number;
  effectiveProb?: number;
  consensusGap?: number;
  completenessScore?: number;
  marketTier?: FeaturedMarketTier;
  regime?: AccumulatorRegime;
  tiers: AccumulatorTier[];
  status: FeaturedTipStatus;
  homeScore?: number | null;
  awayScore?: number | null;
  snapshotLocked: boolean;
  createdAt: string;
  settledAt?: string | null;
}

export interface FeaturedTierEvaluationStats {
  total: number;
  settled: number;
  won: number;
  lost: number;
  voidCount: number;
  pending: number;
  winRate: number;
  flatRoiPct: number;
  avgTotalOdds: number;
}

export interface FeaturedTipsEvaluationSummary {
  totalLegs: number;
  settledLegs: number;
  wonLegs: number;
  lostLegs: number;
  voidLegs: number;
  pendingLegs: number;
  legHitRate: number;
  avgLegModelProb: number;
  avgLegOdds: number;
  legFlatRoiPct: number;
  totalSlips: number;
  settledSlips: number;
  wonSlips: number;
  lostSlips: number;
  voidSlips: number;
  pendingSlips: number;
  slipWinRate: number;
  slipFlatRoiPct: number;
  byTier: Record<AccumulatorTier, FeaturedTierEvaluationStats>;
  byRegime?: Record<AccumulatorRegime, FeaturedTierEvaluationStats>;
}

export interface FeaturedTipsEvaluationResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  sqliteGate?: SqliteGateState;
  summary: FeaturedTipsEvaluationSummary;
  accumulators: FeaturedAccumulatorGroupDTO[];
  legs: FeaturedTipLegRecord[];
}

export interface FeaturedTipsResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  sqliteGate?: SqliteGateState;
  evOnly?: boolean;
  regime?: AccumulatorRegime;
  batchDate?: string;
  dayRange?: string;
  dayRangeLabel?: string;
  count: number;
  totalOdds: number;
  avgEvEdge?: number;
  maxEvEdge?: number;
  minEvThreshold?: number;
  tips: FeaturedTipDTO[];
  accumulators?: FeaturedAccumulatorGroupDTO[];
  slateDiagnostics?: FeaturedSlateDiagnostics;
  comboMarketsByFixture?: Record<string, FeaturedTipComboOptionDTO[]>;
  highestAccuracyThreshold?: number;
  maxLeagueAccuracy?: number;
  qualifyingLeagues?: Array<{ league: string; leagueName: string; accuracy: number; settled: number; won: number }>;
}

export interface LeagueOptionDTO {
  code: string;
  name: string;
  country?: string;
  leagueUrl?: string;
  historyWon?: number;
  historyLost?: number;
  historyVoid?: number;
  historySettled?: number;
  historyWinRate?: number;
  historyLossRate?: number;
  isTopWinning?: boolean;
  topWinningRank?: number;
  isMostLosing?: boolean;
  mostLosingRank?: number;
}

export interface StandingsCatalogItem {
  code: string;
  name: string;
  country: string;
  leagueUrl?: string;
  hasStandings: boolean;
  teamCount: number;
  groupCount: number;
  updatedAt?: string;
  popularityScore: number;
}

export interface FavoriteLeagueEntry {
  code: string;
  name: string;
  country?: string;
  addedAt: number;
}

export interface EngineSettings {
  rollingMatchWindow: number; // e.g. 10, 15, 20
  safeWinThreshold: number; // e.g. 0.70 (70%)
  homeAdvantageFactor: number; // default 1.15
  formDecayRate: number; // 0.85
  autoSyncDaily: boolean;
  colorTheme?: 'opta-emerald' | 'champions-crimson' | 'ballon-gold' | 'volt-lime';
  /** Fixture list layout. Persisted in app_settings (engine_settings) so it
   * survives redeploys; set from Settings, not from the fixtures view. */
  viewMode?: 'WIREFRAME' | 'CARDS';
  /** Keep the Railway server awake with a light client-side poll. */
  keepAwake?: boolean;
  volatilityTemperatureAlpha?: number; // T = V_L ^ alpha (default 1.0, [0.5, 1.5])
  minEvBase?: number; // Baseline EV threshold before V_L scaling (default 0.03)
  kellyBaseFraction?: number; // Baseline fractional Kelly before 1/V_L scaling (default 0.25)
  monteCarloSigmaBase?: number; // Baseline xG shock std dev before * V_L (default 0.22)
  favoriteLeagues?: FavoriteLeagueEntry[];
  /** #2 — enable the parallel Dixon–Coles MLE lambda source (A/B only; default off). */
  useMleLambda?: boolean;
  /** #2 — log-space blend weight for the MLE lambda when enabled (0–0.5). */
  mleBlendWeight?: number;
  /** #1 — explicit market blend weight override (0–0.5); unset = tuned default. */
  marketBlendWeightOverride?: number;
  /** #9 — Elo K override (grid 16/20/28/36; unset = per-tier tuned default 28). */
  eloK?: number;
  /** #3 — Elo half-life in days override (unset = per-tier profile). */
  eloHalfLifeDays?: number;
  /** #9 — season-boundary Elo regression fraction (0–0.5; default 0.30). */
  seasonRegressionFraction?: number;
  /** #3 — explicit form-decay override for tuning grids (unset = per-tier profile). */
  formDecayRateOverride?: number;
  /** #4 — use OLS-fitted shot-threat weights (default true; false = old hard-coded weights, for A/B). */
  useFittedShotWeights?: boolean;
  /** Fix 6 (skipped matches), extended by the 70% gate removal
   * (2026-12-31) — predict thin-data fixtures (below the former 70%
   * bar, depth 0–5, including the old 0–1 hard floor) with extra
   * shrinkage toward the league average instead of skipping them.
   * Predictions are capped at LOW conviction, need a doubled EV bar
   * for a pick, and are excluded from featured accumulators. Default
   * ON: the synthetic A/B harness (scripts/engine-ab.ts
   * `runThinDataAB`, n=200, depths 2–5) shows extra shrinkage is a
   * wash vs no shrinkage (RPS 0.2168 vs 0.2163, LL 1.0428 vs 1.0418;
   * holdout RPS 0.2051 vs 0.2055) and thin predictions overall sit
   * close to full-history defaults (RPS 0.2168 vs 0.2147). Set false
   * to predict thin fixtures WITHOUT the extra shrinkage — nothing is
   * skipped either way anymore. */
  predictThinDataWithShrinkage?: boolean;
}

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  rollingMatchWindow: 15,
  safeWinThreshold: 0.72,
  homeAdvantageFactor: 1.12,
  formDecayRate: 0.85,
  autoSyncDaily: true,
  viewMode: 'WIREFRAME',
  keepAwake: true,
  volatilityTemperatureAlpha: 1.0,
  minEvBase: 0.03,
  kellyBaseFraction: 0.25,
  monteCarloSigmaBase: 0.13,
  /** Fix 6 — thin-data predictions on by default (see the
   * predictThinDataWithShrinkage doc; synthetic A/B shows no material
   * degradation). */
  predictThinDataWithShrinkage: true,
};

export function cleanFixtureId(id?: string): string {
  return String(id || '')
    .replace(/^fs_hist_/, '')
    .replace(/^fs_/, '')
    .replace(/^mb_/, '')
    .replace(/^hist_/, '')
    .replace(/^scraped_/, '')
    .trim();
}

export interface ProviderStatus {
  id: string;
  name: string;
  type: 'CSV' | 'REST' | 'HYBRID' | 'SCRAPER';
  status: 'ONLINE' | 'STANDBY' | 'DEGRADED';
  latencyMs: number;
  description: string;
  features: string[];
}

export interface LeagueStandingEntry {
  rank: number;
  teamId?: string;
  teamName: string;
  badge?: string;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
  form?: ('W' | 'D' | 'L')[];
  zoneCode?: string;
  zoneColor?: string;
  zoneLabel?: string;
}

export interface LeagueStandingGroup {
  name: string;
  table: LeagueStandingEntry[];
}

export interface LeagueStandingTable {
  leagueCode: string;
  leagueName: string;
  country?: string;
  leagueUrl?: string;
  season?: string;
  tournamentId?: string;
  updatedAt: string;
  source: 'FLASHSCORE_SCRAPED' | 'ESPN';
  table: LeagueStandingEntry[];
  groups?: LeagueStandingGroup[];
}

export interface BetSelection {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  leagueName: string;
  marketKey: string;
  marketName: string;
  odds: number;
  /**
   * Best-pick fix 1 — true only when `odds` are real Melbet odds for this
   * market. A market with no Melbet price has no odds at all (there is no
   * fair-odds fallback anymore) and must never enter the slip; settlement
   * would pay out at a fictional price. Call sites set this;
   * App.handleToggleSelection refuses any new add where it is not true.
   * Absent (legacy stored selections) is treated as not-Melbet for new
   * adds; removal is unaffected.
   */
  isMelbet?: boolean;
  matchDate?: string;
  kickOffTime?: string;
  timestamp?: number;
  status?: 'PENDING' | 'WON' | 'LOST' | 'VOID';
  matchStatus?: 'SCHEDULED' | 'LIVE' | 'FINISHED' | 'CANCELLED' | 'POSTPONED';
  minute?: number;
  score?: { home: number; away: number };
}

export interface SlipBet {
  id: string;
  userId?: string;
  stake: number;
  totalOdds: number;
  potentialWin: number;
  currency: 'Birr';
  status: 'PENDING' | 'WON' | 'LOST' | 'VOID';
  selections: BetSelection[];
  placedAt: string;
  evaluatedAt?: string;
}

export interface PublicMarketAccuracy {
  key: string;
  label: string;
  evaluated: number;
  won: number;
  lost: number;
  winPct: number;
}

export interface PublicSettledVerdict {
  id: string;
  matchDate: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  score: { home: number; away: number };
  pickLabel: string;
  outcome: 'WON' | 'LOST';
}

export interface PublicPerformanceSummary {
  updatedAt: string;
  sourceState: 'LIVE' | 'SNAPSHOT' | 'EMPTY';
  totalEvaluated: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  winPct: number;
  lossPct: number;
  oneX2AccuracyPct: number;
  oneX2Evaluated: number;
  featuredTips: {
    settledLegs: number;
    wonLegs: number;
    lostLegs: number;
    hitRatePct: number;
    avgOdds: number;
    flatRoiPct: number;
  };
  coverage: {
    historicalMatches: number;
    leaguesCovered: number;
    calibratedLeagues: number;
  };
  markets: PublicMarketAccuracy[];
  recentVerdicts: PublicSettledVerdict[];
}

export interface TeamSuggestionMatchDTO {
  fixtureId: string;
  opponent: string;
  isHome: boolean;
  leagueName: string;
  matchDate: string;
  kickOffTime: string;
  status: Fixture['status'];
  score?: { home: number; away: number };
  minute?: number;
}

export interface TeamSuggestionDTO {
  name: string;
  badge?: string;
  leagueCode?: string;
  leagueName?: string;
  matchCount: number;
  liveCount?: number;
  upcomingCount?: number;
  historyCount?: number;
  nextMatch?: TeamSuggestionMatchDTO;
}

export interface TeamSuggestionsResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  teams: TeamSuggestionDTO[];
}

export interface TeamProfileMatchRecord {
  id: string;
  fixtureId?: string;
  date: string;
  season?: string;
  kickOffTime?: string;
  competition: string;
  leagueCode?: string;
  isHome: boolean;
  homeTeam: string;
  awayTeam: string;
  opponent: string;
  homeScore: number;
  awayScore: number;
  goalsFor: number;
  goalsAgainst: number;
  result: 'W' | 'D' | 'L';
  htHomeScore?: number;
  htAwayScore?: number;
  shotsFor?: number;
  shotsAgainst?: number;
  shotsOnTargetFor?: number;
  shotsOnTargetAgainst?: number;
  cornersFor?: number;
  cornersAgainst?: number;
  possessionPct?: number;
  opponentElo?: number;
  prediction?: {
    tipName: string;
    tipProb: number;
    outcomeState?: 'WON' | 'LOST' | 'VOID' | 'PENDING';
    homeXG?: number;
    awayXG?: number;
  };
}

export interface TeamProfileSplitsStats {
  matchesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  winRatePct: number;
  drawRatePct: number;
  lossRatePct: number;
  points: number;
  ppg: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDiff: number;
  avgGoalsFor: number;
  avgGoalsAgainst: number;
  cleanSheets: number;
  cleanSheetPct: number;
  failedToScore: number;
  failedToScorePct: number;
  bttsCount: number;
  bttsPct: number;
  over15Pct: number;
  over25Pct: number;
  over35Pct: number;
  avgShotsFor?: number;
  avgShotsAgainst?: number;
  avgShotsOnTargetFor?: number;
  avgShotsOnTargetAgainst?: number;
  avgCornersFor?: number;
  avgCornersAgainst?: number;
  avgPossessionPct?: number;
  statsSampleCount: number;
}

export interface TeamProfileCompetitionBreakdown {
  leagueCode: string;
  leagueName: string;
  matchesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  ppg: number;
}

export interface TeamProfileStandingAppearance {
  leagueCode: string;
  leagueName: string;
  country: string;
  season?: string;
  groupName?: string;
  rank: number;
  totalTeams: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
  ppg: number;
  form?: ('W' | 'D' | 'L')[];
  zoneCode?: string;
  zoneLabel?: string;
  table: LeagueStandingTable;
}

export interface TeamProfileModelRecord {
  totalTracked: number;
  settledCount: number;
  wonCount: number;
  lostCount: number;
  voidCount: number;
  primaryHitRatePct: number;
  homePickSettled: number;
  homePickWon: number;
  awayPickSettled: number;
  awayPickWon: number;
  bttsSettled: number;
  bttsWon: number;
  ou25Settled: number;
  ou25Won: number;
  activeValueEdges: Array<{
    id: string;
    fixtureId: string;
    opponent: string;
    isHome: boolean;
    matchDate: string;
    kickOffTime: string;
    marketName: string;
    melbetOdds: number;
    evEdge: number;
    modelProb: number;
    tier: ValueEdgeTier;
  }>;
  userBetCount: number;
}

export interface TeamProfileDTO {
  teamName: string;
  aliases: string[];
  badge?: string;
  cohort: string;
  primaryLeagueCode?: string;
  primaryLeagueName?: string;
  country?: string;
  competitions: string[];
  eloRating: number;
  eloTrend: TeamEloTrendPoint[];
  formTrend?: TeamFormTrendSummary;
  attackStrength: number;
  defenseStrength: number;
  homeAttackStrength?: number;
  homeDefenseStrength?: number;
  awayAttackStrength?: number;
  awayDefenseStrength?: number;
  restDays?: number;
  lastMatchDate?: string;
  standings: TeamProfileStandingAppearance[];
  splits: {
    overall: TeamProfileSplitsStats;
    home: TeamProfileSplitsStats;
    away: TeamProfileSplitsStats;
  };
  competitionsBreakdown: TeamProfileCompetitionBreakdown[];
  liveAndUpcoming: Fixture[];
  currentSeason: string;
  currentSeasonMatchCount: number;
  recentMatches: TeamProfileMatchRecord[];
  modelTrackRecord: TeamProfileModelRecord;
  generatedAt: string;
}

export interface TeamProfileResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  profile: TeamProfileDTO | null;
  error?: string;
}

export type ManualLeagueRankingOverrideTier = 'TOP_WINNING' | 'MOST_LOSING' | 'NEUTRAL';

export interface PersistedLeaguePerformanceRecord {
  leagueKey: string;
  leagueCode: string;
  leagueName: string;
  country?: string;
  dbWon: number;
  dbLost: number;
  dbVoid: number;
  importedWon: number;
  importedLost: number;
  importedVoid: number;
  totalWon: number;
  totalLost: number;
  totalVoid: number;
  settledCount: number;
  winRate: number;
  lossRate: number;
  wilsonScore: number;
  lossWilsonScore: number;
  isTopWinning: boolean;
  topWinningRank?: number;
  isMostLosing: boolean;
  mostLosingRank?: number;
  manualOverride?: ManualLeagueRankingOverrideTier;
  updatedAt: string;
}

export interface LeaguePerformanceRankingsResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  totalLeagues: number;
  topWinningCount: number;
  mostLosingCount: number;
  importedLeaguesCount?: number;
  manualOverridesCount?: number;
  rankings: PersistedLeaguePerformanceRecord[];
}

export type ValueEdgeRecommendationStatus = 'PENDING' | 'WON' | 'LOST' | 'VOID';
export type ValueEdgeTier = 'STRONG' | 'MODERATE' | 'SLIGHT';

export interface ValueEdgeRecommendationRecord {
  id: string;
  fixtureId: string;
  league: string;
  leagueName: string;
  homeTeam: string;
  awayTeam: string;
  matchDate: string;
  kickOffTime: string;
  timestamp?: number;
  marketKey: string;
  marketName: string;
  category: string;
  modelProb: number;
  melbetOdds: number;
  impliedProb: number;
  evEdge: number;
  minEvThreshold: number;
  kellyFraction: number;
  tier: ValueEdgeTier;
  convictionTier?: string;
  status: ValueEdgeRecommendationStatus;
  homeScore: number | null;
  awayScore: number | null;
  snapshotLocked: boolean;
  createdAt: string;
  updatedAt: string;
  settledAt?: string | null;
}

export interface ValueEdgeTierStats {
  total: number;
  settled: number;
  won: number;
  lost: number;
  voidCount: number;
  pending: number;
  winRate: number;
  flatRoiPct: number;
  avgEvEdge: number;
  avgOdds: number;
}

export interface ValueEdgeCategoryStats {
  category: string;
  total: number;
  settled: number;
  won: number;
  lost: number;
  voidCount: number;
  pending: number;
  winRate: number;
  flatRoiPct: number;
  avgEvEdge: number;
}

export interface ValueEdgeEvaluationSummary {
  totalPicks: number;
  settledPicks: number;
  wonPicks: number;
  lostPicks: number;
  voidPicks: number;
  pendingPicks: number;
  hitRate: number;
  avgModelProb: number;
  avgMelbetOdds: number;
  avgEvEdge: number;
  flatRoiPct: number;
  totalProfitUnits: number;
  byTier: Record<ValueEdgeTier, ValueEdgeTierStats>;
  byCategory: ValueEdgeCategoryStats[];
}

export interface ValueEdgeEvaluationResponse {
  success: boolean;
  sqliteBlocked?: boolean;
  sqliteGate?: any;
  summary: ValueEdgeEvaluationSummary;
  recommendations: ValueEdgeRecommendationRecord[];
}

export interface LeagueRegistryEntry {
  leagueKey: string;
  leagueCode: string;
  leagueName: string;
  country?: string;
  flashscoreUrl?: string;
  flashscoreTournamentId?: string;
  flashscoreStageId?: string;
  flashscoreTemplateId?: string;
  source?: string;
  lastArchiveSyncedAt?: string;
  lastFixturesSyncedAt?: string;
  lastStandingsSyncedAt?: string;
  archiveMatchesCount: number;
  standingsTeamsCount: number;
  noStandingsUntil?: string;
  updatedAt: string;
}

export type HydrationTaskType =
  | 'ARCHIVE'
  | 'FIXTURES'
  | 'STANDINGS'
  | 'H2H'
  | 'ODDS'
  | 'SHOTS';

export type HydrationTaskStatus =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'COMPLETED'
  | 'SKIPPED'
  | 'FAILED';

export interface HydrationTask {
  id: string;
  fixtureId: string;
  taskType: HydrationTaskType;
  targetKey: string;
  priority: number;
  status: HydrationTaskStatus;
  attempts: number;
  lastError?: string;
  nextRetryAt?: string;
  payloadJson?: string;
  createdAt: string;
  updatedAt: string;
}

/** One recorded Melbet name-variant miss: the Flashscore fixture and the
 * closest Melbet fixture on the same date sharing one team — the pair the
 * matcher could not join. Capped (see MELBET_NAME_VARIANT_PAIRS_MAX) so
 * the snapshot cannot grow unbounded on the Free tier. */
export interface MelbetNameVariantPair {
  fsId: string;
  matchDate: string;
  fsHome: string;
  fsAway: string;
  mbHome: string;
  mbAway: string;
  mbId?: string;
}

export interface DataCompletenessReport {
  evaluatedAt: string;
  totalUpcoming: number;
  /** Score band (reporting only): fixtures scoring >= 0.70 on the
   * 5-pillar availability measurement. The 70% gate is gone
   * (2026-12-31) — this no longer means "eligible for prediction";
   * the field name is kept so existing consumers keep working. */
  eligible70PlusCount: number;
  eligible70PlusPct: number;
  highData90PlusCount: number;
  highData90PlusPct: number;
  avgCompletenessPct: number;
  /** Melbet availability funnel (from the last Full Data Sync snapshot):
   * upcoming fixtures on Melbet vs not. Unset when no fresh snapshot exists. */
  melbetAvailableCount?: number;
  melbetNotAvailableCount?: number;
  /** True when the snapshot was recorded with the Melbet-outage fallback. */
  melbetAvailabilityFallback?: boolean;
  /** Fix 3 (coverage 745/1495) — fixtures on Melbet: the true funnel
   * denominator for "should have a prediction". The 70% gate is gone
   * (2026-12-31), so this no longer intersects with eligibility —
   * Melbet-available IS the predicted set. Field name kept so existing
   * consumers keep working. Unset when no fresh Melbet snapshot exists. */
  eligibleAndMelbetAvailableCount?: number;
  eligibleAndMelbetAvailablePct?: number;
  /** Fix 3 — aggregated Melbet miss reasons for the evaluated set
   * (name_variant / date_mismatch / not_listed), from the snapshot. */
  melbetMissReasons?: Record<string, number>;
  /** Name-variant miss pairs recorded in the snapshot (Flashscore fixture
   * vs the closest same-date Melbet fixture sharing one team), capped at
   * MELBET_NAME_VARIANT_PAIRS_MAX. Lets the next matcher fix be driven by
   * real pairs instead of a bare count. */
  melbetNameVariantPairs?: MelbetNameVariantPair[];
  /** Fix 5 (coverage 745/1495): unstarted rows excluded from the
   * prediction denominator as un-predictable leagues (friendlies, youth,
   * 3rd divisions). They stay listed; they just don't count here. */
  unpredictableExcludedCount?: number;
  pillars: {
    metadataPct: number;
    homeDepth6PlusPct: number;
    awayDepth6PlusPct: number;
    homeDepth2PlusPct: number;
    awayDepth2PlusPct: number;
    leagueBaselinePct: number;
    contextPct: number;
    melbetOddsPct: number;
    h2hPct: number;
    standingsPct: number;
    shotsCoveragePct: number;
  };
}

export interface SyncJobStepAction {
  id: string;
  text: string;
  status: 'running' | 'done' | 'skipped' | 'warn';
  timestamp: number;
}

export interface SyncJobStepRecord {
  stepIndex: number;
  title: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  startedAt?: number;
  completedAt?: number;
  actions: SyncJobStepAction[];
}

export type BacktestComparisonWinner = 'LATEST' | 'OLD' | 'TIE';

export type BacktestMatchVerdict =
  | 'LATEST_BETTER'
  | 'OLD_BETTER'
  | 'BOTH_WON'
  | 'BOTH_LOST'
  | 'VOID'
  | 'PENDING';

export interface BacktestMarketComparisonSummary {
  key: 'PRIMARY_PICK' | '1X2' | 'BTTS' | 'OVER_15' | 'OVER_25' | 'OVER_35';
  label: string;
  settledCount: number;
  oldAccuracyPct: number;
  latestAccuracyPct: number;
  accuracyDeltaPct: number;
  oldBrier: number;
  latestBrier: number;
  brierDelta: number;
  oldLogLoss: number;
  latestLogLoss: number;
  logLossDelta: number;
  winner: BacktestComparisonWinner;
}

export interface BacktestMatchComparisonItem {
  fixtureId: string;
  league: string;
  leagueName: string;
  matchDate: string;
  kickOffTime: string;
  homeTeam: string;
  awayTeam: string;
  status: string;
  actualHomeScore: number | null;
  actualAwayScore: number | null;
  actualOutcome: 'HOME_WIN' | 'DRAW' | 'AWAY_WIN' | null;
  oldTipKey: string;
  oldTipName: string;
  oldTipProb: number;
  oldOutcome: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  latestTipKey: string;
  latestTipName: string;
  latestTipProb: number;
  latestOutcome: 'WON' | 'LOST' | 'VOID' | 'PENDING';
  latestProbForOldPick: number | null;
  probDeltaForOldPick: number | null;
  pickChanged: boolean;
  oldHomeWinProb: number;
  oldDrawProb: number;
  oldAwayWinProb: number;
  latestHomeWinProb: number;
  latestDrawProb: number;
  latestAwayWinProb: number;
  oldBttsProb: number | null;
  latestBttsProb: number;
  bttsDelta: number | null;
  oldOver15Prob: number | null;
  latestOver15Prob: number;
  oldOver25Prob: number | null;
  latestOver25Prob: number;
  oldOver35Prob: number | null;
  latestOver35Prob: number;
  oldHomeXG: number | null;
  oldAwayXG: number | null;
  latestHomeXG: number;
  latestAwayXG: number;
  h2hBttsCount?: number;
  h2hBttsTotal?: number;
  h2hBttsRate?: number;
  h2hBttsAdjustment?: number;
  usedMelbetOdds: boolean;
  usedHistoricalCount: number;
  verdict: BacktestMatchVerdict;
}

export interface BacktestComparisonReport {
  success: boolean;
  error?: string;
  ranAt: string;
  sourceLabel: string;
  sourceExportedAt?: string;
  options: {
    useMelbetOdds: boolean;
    useCalibration: boolean;
    maxMatches: number;
  };
  summary: {
    totalInFile: number;
    comparedCount: number;
    truncatedCount: number;
    duplicatesRemovedCount?: number;
    settledCount: number;
    pendingCount: number;
    voidCount: number;
    oldWonCount: number;
    oldLostCount: number;
    latestWonCount: number;
    latestLostCount: number;
    oldAccuracyPct: number;
    latestAccuracyPct: number;
    accuracyDeltaPct: number;
    latestBetterCount: number;
    oldBetterCount: number;
    bothWonCount: number;
    bothLostCount: number;
    pickChangedCount: number;
    samePickCount: number;
    h2hBttsActiveCount: number;
    overallWinner: BacktestComparisonWinner;
    verdictReason: string;
    calibrationVersion?: string;
    elapsedMs: number;
  };
  markets: BacktestMarketComparisonSummary[];
  comparisons: BacktestMatchComparisonItem[];
}



