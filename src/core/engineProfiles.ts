export type EngineProfileId = 'baseline' | 'non_btts_v2';

export interface EngineProfileConfig {
  id: EngineProfileId;
  label: string;
  shortLabel: string;
  description: string;
  isBaseline: boolean;
  /** Multiplier on shared-tempo Gauss-Hermite overdispersion sigmaDisp (baseline: 1.0). */
  sigmaDispScale: number;
  sigmaDispMin: number;
  sigmaDispMax: number;
  /** When true, initial total-goal seed inverts the overdispersed CDF rather than plain Poisson. */
  useOverdispersedTotalSeed: boolean;
  /** Weight on paired devigged Over 4.5 odds in the joint (lambda, mu) loss (baseline: 0). */
  over45JointLossWeight: number;
  /** Totals logit-space reconciliation parameters (BTTS is strictly excluded & locked to baseline). */
  over15LogitFactor: number;
  over15LogitCap: number;
  over25LogitFactor: number;
  over25LogitCap: number;
  over35LogitFactor: number;
  over35LogitCap: number;
  /** Optional subtle logit shift applied only to Totals (never BTTS). */
  over15LogitShift: number;
  over25LogitShift: number;
  over35LogitShift: number;
  /** Optional slope dampening for Totals logit reconciliation relative to 1.0 (baseline: 1.0). */
  over25DispersionSlope: number;
  over35DispersionSlope: number;
  /** Primary Pick & Double Chance ranking adjustments (baseline reproduces current behavior exactly). */
  over15BoostScale: number;
  over15BoostMinXG: number;
  dcX2VarianceHaircut: number;
  dcX2MarketGapThreshold: number;
  dcX2CorroboratedFairProb: number;
  applyDoubleChanceTipCalibration: boolean;
  relieveCorroboratedAwayUnder15: boolean;
  awayUnder15MaxXG: number;
  under25LowTempoBoost: number;
  under25MaxXG: number;
}

export const DEFAULT_ENGINE_PROFILE_ID: EngineProfileId = 'baseline';

export const ENGINE_PROFILES: Record<EngineProfileId, EngineProfileConfig> = {
  baseline: {
    id: 'baseline',
    label: 'Baseline (Current Live)',
    shortLabel: 'Baseline',
    description: 'Exact current live prediction engine behavior used for clean A/B comparison.',
    isBaseline: true,
    sigmaDispScale: 1.0,
    sigmaDispMin: 0.14,
    sigmaDispMax: 0.28,
    useOverdispersedTotalSeed: false,
    over45JointLossWeight: 0,
    over15LogitFactor: 0.45,
    over15LogitCap: 0.28,
    over25LogitFactor: 0.72,
    over25LogitCap: 0.42,
    over35LogitFactor: 0.78,
    over35LogitCap: 0.46,
    over15LogitShift: 0,
    over25LogitShift: 0,
    over35LogitShift: 0,
    over25DispersionSlope: 1.0,
    over35DispersionSlope: 1.0,
    over15BoostScale: 0.85,
    over15BoostMinXG: 2.30,
    dcX2VarianceHaircut: 0,
    dcX2MarketGapThreshold: 0.07,
    dcX2CorroboratedFairProb: 1.0,
    applyDoubleChanceTipCalibration: false,
    relieveCorroboratedAwayUnder15: false,
    awayUnder15MaxXG: 0,
    under25LowTempoBoost: 0,
    under25MaxXG: 0,
  },
  non_btts_v2: {
    id: 'non_btts_v2',
    label: 'Non-BTTS v2 (Overdispersed Tails)',
    shortLabel: 'Non-BTTS v2',
    description:
      'Backtest-only candidate: wider shared-tempo goal overdispersion, Over 4.5 joint fit anchor, Totals calibration, Double Chance X2 guard, and Primary Pick ranking tweaks. BTTS stays locked to baseline.',
    isBaseline: false,
    sigmaDispScale: 1.38,
    sigmaDispMin: 0.20,
    sigmaDispMax: 0.38,
    useOverdispersedTotalSeed: true,
    over45JointLossWeight: 0.55,
    over15LogitFactor: 0.58,
    over15LogitCap: 0.34,
    over25LogitFactor: 0.86,
    over25LogitCap: 0.48,
    over35LogitFactor: 0.92,
    over35LogitCap: 0.52,
    over15LogitShift: -0.06,
    over25LogitShift: -0.04,
    over35LogitShift: 0.04,
    over25DispersionSlope: 1.08,
    over35DispersionSlope: 1.06,
    over15BoostScale: 0.42,
    over15BoostMinXG: 2.48,
    dcX2VarianceHaircut: 0.035,
    dcX2MarketGapThreshold: 0.04,
    dcX2CorroboratedFairProb: 0.68,
    applyDoubleChanceTipCalibration: true,
    relieveCorroboratedAwayUnder15: true,
    awayUnder15MaxXG: 1.05,
    under25LowTempoBoost: 0.015,
    under25MaxXG: 2.30,
  },
};

export const ENGINE_PROFILE_LIST: EngineProfileConfig[] = [
  ENGINE_PROFILES.baseline,
  ENGINE_PROFILES.non_btts_v2,
];

export function resolveEngineProfile(input?: string | EngineProfileConfig | null): EngineProfileConfig {
  if (!input) return ENGINE_PROFILES.baseline;
  if (typeof input === 'object' && input.id && input.id in ENGINE_PROFILES) {
    return input;
  }
  if (typeof input === 'string' && input in ENGINE_PROFILES) {
    return ENGINE_PROFILES[input as EngineProfileId];
  }
  return ENGINE_PROFILES.baseline;
}

export function normalizeEngineProfileId(input: unknown): EngineProfileId {
  if (typeof input === 'string' && input in ENGINE_PROFILES) {
    return input as EngineProfileId;
  }
  return DEFAULT_ENGINE_PROFILE_ID;
}
