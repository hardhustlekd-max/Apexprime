import React, { useRef, useState } from 'react';

export interface PullToRefreshProps {
  isPullable?: boolean;
  onRefresh: () => Promise<any>;
  refreshingContent?: React.ReactNode;
  pullingContent?: React.ReactNode;
  children: React.ReactNode;
  pullDownThreshold?: number;
  maxPullDownDistance?: number;
  className?: string;
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  isPullable = true,
  onRefresh,
  refreshingContent,
  pullingContent,
  children,
  pullDownThreshold = 68,
  maxPullDownDistance = 96,
  className = '',
}) => {
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const startYRef = useRef<number | null>(null);
  const pullingRef = useRef(false);

  const canStartPull = () => {
    if (!isPullable || isRefreshing || typeof window === 'undefined') return false;
    return (window.scrollY || document.documentElement.scrollTop || 0) <= 2;
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!canStartPull() || e.touches.length !== 1) return;
    startYRef.current = e.touches[0].clientY;
    pullingRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (startYRef.current === null || isRefreshing) return;
    const deltaY = e.touches[0].clientY - startYRef.current;
    if (deltaY <= 0) {
      if (pullingRef.current) {
        pullingRef.current = false;
        setPullDistance(0);
      }
      return;
    }
    if (!canStartPull()) {
      startYRef.current = null;
      setPullDistance(0);
      return;
    }
    pullingRef.current = true;
    const damped = Math.min(maxPullDownDistance, Math.round(deltaY * 0.45));
    setPullDistance(damped);
  };

  const finishPull = async () => {
    const dist = pullDistance;
    startYRef.current = null;
    pullingRef.current = false;
    if (dist >= pullDownThreshold && !isRefreshing) {
      setIsRefreshing(true);
      setPullDistance(Math.min(56, pullDownThreshold));
      try {
        await onRefresh();
      } finally {
        setIsRefreshing(false);
        setPullDistance(0);
      }
    } else {
      setPullDistance(0);
    }
  };

  const showIndicator = isRefreshing || pullDistance > 8;

  return (
    <div
      className={`relative flex-1 flex flex-col ${className}`}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={() => void finishPull()}
      onTouchCancel={() => {
        startYRef.current = null;
        pullingRef.current = false;
        setPullDistance(0);
      }}
    >
      {showIndicator && (
        <div
          className="w-full flex items-center justify-center overflow-hidden transition-all duration-150"
          style={{ height: isRefreshing ? 56 : Math.max(0, pullDistance) }}
        >
          {isRefreshing
            ? refreshingContent || (
                <span className="text-xs text-theme-sub font-medium">Refreshing...</span>
              )
            : pullingContent || null}
        </div>
      )}
      {children}
    </div>
  );
};
