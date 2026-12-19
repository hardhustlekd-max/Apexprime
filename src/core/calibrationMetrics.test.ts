import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBucketDefinitions,
  computeCalibrationBuckets,
  computeMacroCalibrationStats,
  evaluateCalibrationStatus,
  CalibrationPredictionInput,
} from './calibrationMetrics.js';

test('buildBucketDefinitions respects rangeScope and binWidth', () => {
  const actionable10 = buildBucketDefinitions('10', 'ACTIONABLE');
  assert.equal(actionable10.length, 5);
  assert.equal(actionable10[0].label, '90–100%');
  assert.equal(actionable10[4].label, '50–59.9%');

  const highConf5 = buildBucketDefinitions('5', 'HIGH_CONFIDENCE');
  assert.equal(highConf5.length, 6);
  assert.equal(highConf5[0].label, '95–100%');
  assert.equal(highConf5[5].label, '70–74.9%');

  const full10 = buildBucketDefinitions('10', 'FULL');
  assert.equal(full10.length, 10);
});

test('computeCalibrationBuckets places boundary probabilities accurately in single pass', () => {
  const items: CalibrationPredictionInput[] = [
    { marketCategory: 'OVER_UNDER', probability: 1.0, outcome: 'WON' },
    { marketCategory: 'OVER_UNDER', probability: 0.9, outcome: 'WON' },
    { marketCategory: 'BTTS', probability: 0.899, outcome: 'LOST' },
    { marketCategory: '1X2', probability: 0.5, outcome: 'VOID' },
    { marketCategory: '1X2', probability: 0.55, outcome: 'WON', melbetOdds: 1.8 },
    { marketCategory: '1X2', probability: 0.49, outcome: 'LOST' },
  ];

  const buckets = computeCalibrationBuckets(items, '10', 'ACTIONABLE');
  const b90 = buckets.find((b) => b.id === 'bucket_90_100')!;
  const b80 = buckets.find((b) => b.id === 'bucket_80_90')!;
  const b50 = buckets.find((b) => b.id === 'bucket_50_60')!;

  assert.equal(b90.sampleCount, 2);
  assert.equal(b90.wonCount, 2);
  assert.equal(b90.actualHitRate, 100);

  assert.equal(b80.sampleCount, 1);
  assert.equal(b80.lostCount, 1);

  assert.equal(b50.sampleCount, 2);
  assert.equal(b50.wonCount, 1);
  assert.equal(b50.voidCount, 1);
  assert.equal(b50.settledCount, 1);
  assert.equal(b50.oddsSampleCount, 1);
  assert.ok(Math.abs(b50.flatRoiPct - 80) < 0.01);
});

test('computeMacroCalibrationStats computes ECE, Brier score, and best band', () => {
  const items: CalibrationPredictionInput[] = [
    ...Array.from({ length: 9 }, () => ({ marketCategory: 'OVER_UNDER' as const, probability: 0.9, outcome: 'WON' as const })),
    { marketCategory: 'OVER_UNDER', probability: 0.9, outcome: 'LOST' },
    ...Array.from({ length: 6 }, () => ({ marketCategory: '1X2' as const, probability: 0.5, outcome: 'WON' as const })),
    ...Array.from({ length: 4 }, () => ({ marketCategory: '1X2' as const, probability: 0.5, outcome: 'LOST' as const })),
  ];

  const buckets = computeCalibrationBuckets(items, '10', 'ACTIONABLE');
  const macro = computeMacroCalibrationStats(buckets);

  assert.equal(macro.totalPreds, 20);
  assert.equal(macro.totalSettled, 20);
  assert.equal(macro.overallHitRate, 75);
  assert.equal(macro.hasOddsData, false);
  assert.ok(Math.abs(macro.ecePct - 5) < 0.01);
  assert.ok(macro.brierScore > 0.16 && macro.brierScore < 0.18);
  assert.equal(macro.bestCalibratedBand, '90–100%');
});

test('evaluateCalibrationStatus handles low sample and delta thresholds', () => {
  assert.equal(evaluateCalibrationStatus(3, 0).tone, 'default');
  assert.equal(evaluateCalibrationStatus(10, 1.5).tone, 'success');
  assert.equal(evaluateCalibrationStatus(10, 5.2).tone, 'accent');
  assert.equal(evaluateCalibrationStatus(10, -4.5).tone, 'warning');
  assert.equal(evaluateCalibrationStatus(10, -9.0).tone, 'danger');
});
