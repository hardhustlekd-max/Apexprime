import React, { useEffect, useRef, useState, useCallback } from 'react';

export interface PullToRefreshProps {
  onRefresh: () => Promise<unknown> | void;
  refreshingContent?: React.ReactNode;
  pullingContent?: React.ReactNode;
  isPullable?: boolean;
  pullDownThreshold?: number;
  maxPullDownDistance?: number;
  resistance?: number;
  className?: string;
  children: React.ReactNode;
}

function hasScrolledParent(target: EventTarget | null, stopAt: HTMLElement | null): boolean {
  let el = target instanceof HTMLElement ? target : null;
  while (el && el !== stopAt && el !== document.body && el !== document.documentElement) {
    if (el.scrollTop > 1) {
      const style = window.getComputedStyle(el);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

function isViewportScrollLocked(): boolean {
  if (typeof document === 'undefined') return false;
  return (
    document.documentElement.style.overflow === 'hidden' ||
    document.body.style.overflow === 'hidden'
  );
}

/**
 * Lightweight, iframe-safe PullToRefresh using strictly passive touch listeners.
 * Avoids non-passive touchmove locks, nested -webkit-overflow-scrolling containers,
 * and stale transform layers that can capture focus/touches across iframe boundaries.
 */
export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  onRefresh,
  refreshingContent = null,
  pullingContent = null,
  isPullable = true,
  pullDownThreshold = 68,
  maxPullDownDistance = 96,
  resistance = 2.1,
  className = '',
  children,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const isRefreshingRef = useRef(false);
  const isMountedRef = useRef(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const dragStateRef = useRef({
    eligible: false,
    isPulling: false,
    thresholdReached: false,
    touchId: null as number | null,
    startX: 0,
    startY: 0,
    pullOffset: 0,
  });

  const applyVisualOffset = useCallback((offset: number, visible: boolean) => {
    if (contentRef.current) {
      contentRef.current.style.transform = offset > 0 ? `translate3d(0, ${offset}px, 0)` : '';
    }
    if (indicatorRef.current) {
      indicatorRef.current.style.opacity = visible ? String(Math.min(1, offset / 48)) : '0';
      indicatorRef.current.style.visibility = visible ? 'visible' : 'hidden';
      indicatorRef.current.style.transform = visible ? `translate3d(0, ${Math.max(0, offset - 36)}px, 0)` : '';
    }
  }, []);

  const resetDrag = useCallback(() => {
    const drag = dragStateRef.current;
    drag.eligible = false;
    drag.isPulling = false;
    drag.thresholdReached = false;
    drag.touchId = null;
    drag.pullOffset = 0;

    if (!isRefreshingRef.current) {
      applyVisualOffset(0, false);
    }
  }, [applyVisualOffset]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !isPullable) {
      resetDrag();
      return;
    }

    const onTouchStart = (e: TouchEvent) => {
      if (isRefreshingRef.current || e.touches.length !== 1) {
        resetDrag();
        return;
      }
      if ((window.scrollY || 0) > 2 || isViewportScrollLocked()) {
        resetDrag();
        return;
      }
      if (hasScrolledParent(e.target, el)) {
        resetDrag();
        return;
      }

      const touch = e.touches[0];
      const drag = dragStateRef.current;
      drag.eligible = true;
      drag.isPulling = false;
      drag.thresholdReached = false;
      drag.touchId = touch.identifier;
      drag.startX = touch.clientX;
      drag.startY = touch.clientY;
      drag.pullOffset = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      const drag = dragStateRef.current;
      if (!drag.eligible || isRefreshingRef.current) return;
      if (e.touches.length !== 1 || (window.scrollY || 0) > 2 || isViewportScrollLocked()) {
        resetDrag();
        return;
      }

      let touch: Touch | undefined;
      for (let i = 0; i < e.touches.length; i++) {
        if (e.touches[i].identifier === drag.touchId) {
          touch = e.touches[i];
          break;
        }
      }
      if (!touch) {
        resetDrag();
        return;
      }

      const dx = touch.clientX - drag.startX;
      const dy = touch.clientY - drag.startY;

      if (dy <= 0 || (!drag.isPulling && Math.abs(dx) > Math.abs(dy) * 0.85)) {
        resetDrag();
        return;
      }

      if (dy < 16 && !drag.isPulling) {
        return;
      }

      drag.isPulling = true;
      const offset = Math.min(maxPullDownDistance, Math.max(0, (dy - 16) / resistance));
      drag.pullOffset = offset;
      drag.thresholdReached = offset >= pullDownThreshold;
      applyVisualOffset(offset, offset > 6);
    };

    const onTouchEnd = () => {
      const drag = dragStateRef.current;
      const shouldTrigger = drag.eligible && drag.isPulling && drag.thresholdReached && !isRefreshingRef.current;
      drag.eligible = false;
      drag.isPulling = false;
      drag.thresholdReached = false;
      drag.touchId = null;
      drag.pullOffset = 0;

      if (!shouldTrigger) {
        applyVisualOffset(0, false);
        return;
      }

      isRefreshingRef.current = true;
      setIsRefreshing(true);
      applyVisualOffset(Math.min(54, pullDownThreshold), true);

      Promise.resolve()
        .then(() => onRefreshRef.current())
        .catch(() => {})
        .finally(() => {
          isRefreshingRef.current = false;
          if (isMountedRef.current) {
            setIsRefreshing(false);
            applyVisualOffset(0, false);
          }
        });
    };

    const onAbortGesture = () => {
      resetDrag();
    };

    const onVisibilityAbort = () => {
      if (document.hidden) {
        resetDrag();
      }
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onAbortGesture, { passive: true });
    window.addEventListener('blur', onAbortGesture);
    window.addEventListener('pagehide', onAbortGesture, { capture: true });
    document.addEventListener('visibilitychange', onVisibilityAbort);

    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onAbortGesture);
      window.removeEventListener('blur', onAbortGesture);
      window.removeEventListener('pagehide', onAbortGesture, { capture: true });
      document.removeEventListener('visibilitychange', onVisibilityAbort);
    };
  }, [isPullable, maxPullDownDistance, pullDownThreshold, resistance, applyVisualOffset, resetDrag]);

  return (
    <div ref={containerRef} className={`relative w-full ${className}`}>
      <div
        ref={indicatorRef}
        aria-hidden={!isRefreshing}
        className="pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center transition-opacity duration-150"
        style={{
          opacity: isRefreshing ? 1 : 0,
          visibility: isRefreshing ? 'visible' : 'hidden',
        }}
      >
        {isRefreshing ? refreshingContent : pullingContent || refreshingContent}
      </div>
      <div
        ref={contentRef}
        className="transition-transform duration-150 ease-out will-change-auto"
      >
        {children}
      </div>
    </div>
  );
};

PullToRefresh.displayName = 'PullToRefresh';
