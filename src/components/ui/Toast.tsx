import React from 'react';
import { Check, Info, AlertCircle } from 'lucide-react';

export interface ToastProps {
  message: string | null;
  type?: 'success' | 'info' | 'danger';
  onDismiss?: () => void;
}

export const Toast: React.FC<ToastProps> = React.memo(({
  message,
  type = 'info',
  onDismiss,
}) => {
  if (!message) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      onClick={onDismiss}
      className="fixed inset-0 z-[120] bg-theme-overlay flex items-center justify-center p-4 popup-backdrop-enter"
    >
      <div
        onClick={(e) => {
          e.stopPropagation();
          onDismiss?.();
        }}
        className={`bg-theme-glass border rounded-3xl px-7 py-6 flex flex-col items-center gap-3 text-center max-w-xs w-full shadow-theme-md popup-card-enter ${
          type === 'danger' ? 'border-rose-500/45' : 'border-theme-accent'
        }`}
      >
        <div
          className={`w-11 h-11 rounded-2xl flex items-center justify-center ${
            type === 'success'
              ? 'bg-theme-primary text-theme-primary-text'
              : type === 'danger'
              ? 'bg-rose-500/15 text-theme-danger border border-rose-500/35'
              : 'bg-theme-primary-subtle text-theme-primary border border-theme-accent'
          }`}
        >
          {type === 'success' ? (
            <Check className="w-5 h-5 stroke-[2.5]" />
          ) : type === 'danger' ? (
            <AlertCircle className="w-5 h-5 stroke-[2.25]" />
          ) : (
            <Info className="w-5 h-5 stroke-[2.25]" />
          )}
        </div>
        <span className="text-base font-bold text-theme-main tracking-[-0.015em] break-words leading-snug">
          {message}
        </span>
      </div>
    </div>
  );
});

Toast.displayName = 'Toast';
