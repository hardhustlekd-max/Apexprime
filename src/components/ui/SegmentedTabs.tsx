import React from 'react';

export interface SegmentedTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  count?: number | string;
  buttonId?: string;
}

export interface SegmentedTabsProps<T extends string = string> {
  items: SegmentedTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  variant?: 'card' | 'subtle' | 'pill';
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function SegmentedTabs<T extends string = string>({
  items,
  value,
  onChange,
  variant = 'subtle',
  size = 'sm',
  fullWidth = false,
  className = '',
  ariaLabel = 'Tabs',
}: SegmentedTabsProps<T>) {
  const isPill = variant === 'pill';
  const containerRadiusCls = isPill ? 'rounded-full' : 'rounded-xl';

  const containerBg =
    variant === 'card'
      ? `bg-theme-glass border border-theme-subdued p-[0.1875rem] ${containerRadiusCls}`
      : `bg-theme-subtle border border-theme-subdued glass-surface p-[0.1875rem] ${containerRadiusCls}`;

  const containerSize =
    size === 'xs'
      ? 'h-[1.75rem] min-h-[1.75rem]'
      : size === 'md'
      ? 'h-[2.375rem] min-h-[2.375rem]'
      : 'h-[2.125rem] min-h-[2.125rem]';

  const btnHeight =
    size === 'xs'
      ? 'h-full px-1.5 sm:px-2 text-xs'
      : size === 'md'
      ? 'h-full px-3 sm:px-3.5 text-base'
      : 'h-full px-2.5 sm:px-3 text-sm';

  const tabRadiusCls = isPill ? 'rounded-full' : 'rounded-lg';
  const countRadiusCls = isPill ? 'rounded-full' : 'rounded-md';

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`flex items-center gap-0.5 overflow-x-auto no-scrollbar flex-nowrap font-sans ${containerSize} ${containerBg} ${
        fullWidth ? 'w-full' : 'shrink-0'
      } ${className}`}
    >
      {items.map((item) => {
        const isActive = value === item.id;
        return (
          <button
            key={item.id}
            id={item.buttonId}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(item.id)}
            className={`${
              fullWidth ? 'flex-1 min-w-0' : 'shrink-0'
            } ${btnHeight} ${tabRadiusCls} transition-[background-color,color,transform] duration-150 whitespace-nowrap cursor-pointer flex items-center justify-center gap-1 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
              isActive
                ? 'bg-theme-primary text-theme-primary-text font-semibold'
                : 'text-theme-sub hover:text-theme-main font-medium'
            }`}
          >
            <span className="whitespace-nowrap truncate">{item.label}</span>
            {item.count !== undefined && (
              <span
                className={`${
                  size === 'xs' ? 'h-[0.9375rem] min-w-[0.9375rem] px-1 text-[0.5625rem]' : 'h-[1.125rem] min-w-[1.125rem] px-1.5 text-2xs'
                } ${countRadiusCls} inline-flex items-center justify-center leading-none tabular-nums font-semibold shrink-0 ${
                  isActive
                    ? 'bg-black/20 text-theme-primary-text'
                    : 'bg-theme-card text-theme-main'
                }`}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
