import React from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'subtle' | 'ghost' | 'danger' | 'inverse';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'icon';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  pill?: boolean;
  children: React.ReactNode;
  className?: string;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  /* Phase 1: the press scale lives ONLY on primary (see §4.6 — no scale on
     cards/list controls; it feels twitchy at list scale). */
  primary:
    'bg-theme-primary bg-theme-primary-hover text-theme-primary-text font-semibold active:scale-[0.98]',
  secondary:
    'bg-theme-card hover:bg-theme-subtle text-theme-main font-medium border border-theme-subdued hover:border-theme',
  subtle:
    'bg-theme-subtle hover:bg-theme-card-elevated text-theme-main font-medium',
  ghost:
    'bg-transparent hover:bg-theme-subtle text-theme-sub hover:text-theme-main font-medium',
  danger:
    'bg-theme-live hover:brightness-110 text-white font-semibold',
  inverse:
    'bg-[var(--text-primary)] text-[var(--bg-primary)] hover:opacity-90 font-semibold',
};

/* Phase 1 touch targets: md 44px, lg 48px, sm 40px, icon 44x44px.
   xs stays 28px for dense chips — desktop-only / secondary actions, NOT a
   primary mobile tap target. */
const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'h-[1.75rem] min-h-[1.75rem] px-2.5 text-xs gap-1',
  sm: 'h-[2.5rem] min-h-[2.5rem] px-3 text-sm gap-1.5',
  md: 'h-[2.75rem] min-h-[2.75rem] px-3.5 text-sm gap-1.5',
  lg: 'h-[3rem] min-h-[3rem] px-4 text-base gap-2',
  icon: 'h-[2.75rem] w-[2.75rem] min-h-[2.75rem] min-w-[2.75rem] p-0 justify-center',
};

export const Button: React.FC<ButtonProps> = ({
  variant = 'subtle',
  size = 'md',
  fullWidth = false,
  pill = false,
  type = 'button',
  children,
  className = '',
  ...props
}) => {
  const radiusCls = pill
    ? 'rounded-full'
    : size === 'xs'
    ? 'rounded-lg'
    : 'rounded-xl';

  return (
    <button
      type={type}
      className={`inline-flex items-center justify-center whitespace-nowrap shrink-0 font-sans transition-[background-color,border-color,color,opacity,transform] duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100 ${radiusCls} ${
        fullWidth ? 'w-full' : ''
      } ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...props}
    >
      {children}
    </button>
  );
};
