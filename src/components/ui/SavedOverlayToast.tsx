import React from 'react';
import { Check } from 'lucide-react';

export interface SavedOverlayToastProps {
  isOpen: boolean;
  message?: string;
  onDismiss?: () => void;
}

export const SavedOverlayToast: React.FC<SavedOverlayToastProps> = React.memo(({
  isOpen,
  message = 'Settings Saved',
  onDismiss,
}) => {
  if (!isOpen) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      onClick={onDismiss}
      className="fixed inset-0 z-[120] bg-theme-overlay flex items-center justify-center p-4 popup-backdrop-enter"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-theme-glass border border-theme-accent shadow-theme-md rounded-3xl px-7 py-6 flex flex-col items-center gap-3 text-center max-w-xs w-full popup-card-enter"
      >
        <div className="w-11 h-11 rounded-2xl bg-theme-primary text-theme-primary-text flex items-center justify-center">
          <Check className="w-5 h-5 stroke-[2.5]" />
        </div>
        <span className="text-base font-bold text-theme-main tracking-[-0.015em]">
          {message}
        </span>
      </div>
    </div>
  );
});

SavedOverlayToast.displayName = 'SavedOverlayToast';
