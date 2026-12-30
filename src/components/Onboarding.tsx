import React, { useState } from 'react';
import { CheckCircle2, MousePointerClick, Ticket, X } from 'lucide-react';
import { Button } from './ui/index.js';

const ONBOARDING_SEEN_KEY = 'onboardingSeen';

/** True once the user has completed or skipped onboarding. Stored in localStorage. */
export function hasSeenOnboarding(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markOnboardingSeen(): void {
  try {
    window.localStorage.setItem(ONBOARDING_SEEN_KEY, '1');
  } catch {
    // Private mode / storage unavailable: onboarding just shows again next run.
  }
}

const SCREENS = [
  {
    icon: <CheckCircle2 className="w-8 h-8 text-theme-primary" aria-hidden="true" />,
    title: 'Picks, not guarantees',
    body: 'The model gives a probability for every match. A 68% pick still loses about a third of the time — tips are model outputs, not guarantees.',
  },
  {
    icon: <MousePointerClick className="w-8 h-8 text-theme-primary" aria-hidden="true" />,
    title: 'Tap a pick to add it to your slip',
    body: 'Every fixture card shows the model\u2019s pick. Tap it and it lands in your bet slip, ready to combine into an acca.',
  },
  {
    icon: <Ticket className="w-8 h-8 text-theme-primary" aria-hidden="true" />,
    title: 'Your bets live under Bets',
    body: 'Placed slips, win rate and profit/loss all live under the Bets tab — check back after full-time to see how a pick settled.',
  },
];

export interface OnboardingProps {
  /** Called after the user finishes or skips, so the parent can unmount this. */
  onDone?: () => void;
}

/**
 * Three-screen, skippable first-run onboarding (~30 seconds).
 *
 * WIRING (App.tsx, parent-owned): render once at the root, above the main
 * shell, only when the user has not seen it:
 *
 *   const [showOnboarding, setShowOnboarding] = useState(() => !hasSeenOnboarding());
 *   ...
 *   {showOnboarding && <Onboarding onDone={() => setShowOnboarding(false)} />}
 *
 * Import from './components/Onboarding.js' and `hasSeenOnboarding` from the
 * same module. No account is required to see it.
 */
export const Onboarding: React.FC<OnboardingProps> = ({ onDone }) => {
  const [step, setStep] = useState(0);
  const isLast = step === SCREENS.length - 1;
  const screen = SCREENS[step];

  const finish = () => {
    markOnboardingSeen();
    onDone?.();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to ApexTips"
      className="fixed inset-0 z-[130] bg-theme-bg/90 backdrop-blur-sm flex items-end sm:items-center justify-center p-4 font-sans"
    >
      <div className="w-full max-w-sm bg-theme-card border border-theme-subdued rounded-2xl shadow-theme-md p-6 space-y-5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-1.5" aria-label={`Step ${step + 1} of ${SCREENS.length}`}>
            {SCREENS.map((_, i) => (
              <span
                key={i}
                className={`h-1.5 rounded-full transition-all duration-150 ${
                  i === step ? 'w-6 bg-theme-primary' : 'w-1.5 bg-theme-subtle'
                }`}
              />
            ))}
          </div>
          <button
            type="button"
            onClick={finish}
            className="w-11 h-11 -mt-2 -mr-2 rounded-xl hover:bg-theme-subtle text-theme-sub hover:text-theme-main flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            aria-label="Skip onboarding"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-3 text-center">
          <div className="flex justify-center">{screen.icon}</div>
          <h2 className="text-lg font-bold text-theme-main tracking-[-0.015em]">{screen.title}</h2>
          <p className="text-sm text-theme-sub leading-relaxed">{screen.body}</p>
        </div>

        <div className="space-y-2">
          <Button
            variant="primary"
            size="lg"
            fullWidth
            onClick={() => {
              if (isLast) finish();
              else setStep((s) => Math.min(SCREENS.length - 1, s + 1));
            }}
          >
            <span>{isLast ? 'Start exploring' : 'Next'}</span>
          </Button>
          {!isLast && (
            <Button variant="ghost" size="sm" fullWidth onClick={finish}>
              <span>Skip</span>
            </Button>
          )}
        </div>

        <p className="text-center text-xs text-theme-dim">
          Tips are model outputs, not guarantees. 18+. Bet responsibly.
        </p>
      </div>
    </div>
  );
};
