import React from 'react';

export type CardSurface = 'default' | 'elevated' | 'subtle' | 'interactive' | 'selected';
export type CardPadding = 'none' | 'sm' | 'md' | 'lg';
export type CardRadius = 'lg' | 'xl' | '2xl' | '3xl';

export interface CardProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
  surface?: CardSurface;
  elevated?: boolean;
  padding?: CardPadding;
  radius?: CardRadius;
  className?: string;
}

const SURFACE_CLASSES: Record<CardSurface, string> = {
  default: 'bg-theme-card border border-theme-subdued',
  elevated: 'bg-theme-card-elevated border border-theme-subdued shadow-theme-sm',
  subtle: 'bg-theme-subtle border border-theme-subdued',
  interactive:
    'bg-theme-card border border-theme-subdued hover:bg-theme-card-elevated hover:border-theme cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors duration-150',
  selected:
    'bg-theme-card-elevated border border-theme-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors duration-150',
};

const PADDING_CLASSES: Record<CardPadding, string> = {
  none: 'p-0',
  sm: 'p-3',
  md: 'p-3.5 sm:p-4',
  lg: 'p-4 sm:p-5',
};

/* Phase 1 (quiet pitch) radius remap — the prop names are kept so call sites
   don't change, but they now resolve to the new scale (sm 8 / md 12 / lg 16 /
   xl 20 / 2xl 24 / 3xl 28px):
   - 'lg'  -> rounded-lg  (16px, was 7px)
   - 'xl'  -> rounded-xl  (20px — the card radius, was 9px)
   - '2xl' -> rounded-xl  (20px — the default Card radius is 2xl, and cards
                            are 20px per the plan, so 2xl deliberately maps
                            to rounded-xl, not rounded-2xl)
   - '3xl' -> rounded-2xl (24px, sheets / large surfaces, was 14px) */
const RADIUS_CLASSES: Record<CardRadius, string> = {
  lg: 'rounded-lg',
  xl: 'rounded-xl',
  '2xl': 'rounded-xl',
  '3xl': 'rounded-2xl',
};

export const Card: React.FC<CardProps> = ({
  children,
  surface,
  elevated = false,
  padding = 'md',
  radius = '2xl',
  className = '',
  ...props
}) => {
  const resolvedSurface: CardSurface = surface ?? (elevated ? 'elevated' : 'default');

  return (
    <div
      className={`text-theme-main transition-colors duration-150 font-sans ${SURFACE_CLASSES[resolvedSurface]} ${PADDING_CLASSES[padding]} ${RADIUS_CLASSES[radius]} ${className}`}
      {...props}
    >
      {children}
    </div>
  );
};
