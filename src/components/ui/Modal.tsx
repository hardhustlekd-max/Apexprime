import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { BACK_LAYER_PRIORITY, useBackNavigationLayer } from '../../core/mobileBackNavigation.js';

let openModalCount = 0;
let prevHtmlOverflow = '';
const activeModalStack: symbol[] = [];

export const hasActiveModalDialog = (): boolean => activeModalStack.length > 0;

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: string;
  icon?: React.ReactNode;
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  maxWidth?: 'max-w-sm' | 'max-w-md' | 'max-w-xl' | 'max-w-2xl' | 'max-w-3xl' | 'max-w-4xl';
  mobileSheet?: boolean;
  bodyClassName?: string;
  closeLabel?: string;
  zIndexClass?: string;
  closeOnEscape?: boolean;
  closeOnBackdropClick?: boolean;
}

export const Modal: React.FC<ModalProps> = React.memo(({
  isOpen,
  onClose,
  title,
  subtitle,
  icon,
  headerActions,
  footer,
  children,
  maxWidth = 'max-w-2xl',
  mobileSheet = false,
  bodyClassName = 'p-3 sm:p-3.5 overflow-y-auto overscroll-contain flex-1',
  closeLabel = 'Close modal',
  zIndexClass = 'z-50',
  closeOnEscape = true,
  closeOnBackdropClick = true,
}) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useBackNavigationLayer({
    isOpen,
    priority: BACK_LAYER_PRIORITY.MODAL,
    onBack: () => onCloseRef.current(),
  });

  useEffect(() => {
    if (!isOpen) return;

    const modalToken = Symbol('modal');
    activeModalStack.push(modalToken);

    if (typeof document !== 'undefined') {
      if (openModalCount === 0) {
        prevHtmlOverflow = document.documentElement.style.overflow;
        document.documentElement.style.overflow = 'hidden';
      }
      openModalCount += 1;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !closeOnEscape) return;
      if (activeModalStack[activeModalStack.length - 1] !== modalToken) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      const idx = activeModalStack.lastIndexOf(modalToken);
      if (idx !== -1) activeModalStack.splice(idx, 1);
      if (typeof document !== 'undefined') {
        openModalCount = Math.max(0, openModalCount - 1);
        if (openModalCount === 0) {
          document.documentElement.style.overflow = prevHtmlOverflow;
        }
      }
    };
  }, [isOpen, closeOnEscape]);

  if (!isOpen) return null;

  const modalNode = (
    <div
      role="dialog"
      aria-modal="true"
      className={`fixed inset-0 ${zIndexClass} flex justify-center bg-theme-overlay popup-backdrop-enter font-sans ${
        mobileSheet ? 'items-end sm:items-center p-0 sm:p-3' : 'items-center p-2.5 sm:p-3.5'
      }`}
    >
      <div
        className={`absolute inset-0 ${closeOnBackdropClick ? 'cursor-pointer' : 'cursor-default'}`}
        onClick={closeOnBackdropClick ? onClose : undefined}
        aria-hidden="true"
      />
      <div
        className={`relative z-10 bg-theme-card border border-theme-subdued text-theme-main w-full ${maxWidth} overflow-hidden shadow-theme-md flex flex-col ${
          mobileSheet
            ? 'rounded-t-2xl sm:rounded-2xl max-h-[86vh] sheet-slide-enter'
            : 'rounded-2xl max-h-[86vh] popup-card-enter'
        }`}
      >
        {mobileSheet && (
          <div className="w-8 h-1 bg-theme-dim/40 rounded-full mx-auto mt-2 mb-0.5 sm:hidden shrink-0 opacity-70" />
        )}

        {/* Header */}
        <div className="min-h-[3rem] px-4 py-2.5 bg-theme-card border-b border-theme-subdued flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {icon && (
              <span className="text-theme-sub shrink-0 flex items-center justify-center">
                {icon}
              </span>
            )}
            <div className="min-w-0">
              <h3 className="font-semibold text-base sm:text-lg text-theme-main truncate tracking-[-0.02em]">
                {title}
              </h3>
              {subtitle && <p className="text-xs font-normal text-theme-dim truncate">{subtitle}</p>}
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {headerActions}
            <button
              type="button"
              onClick={onClose}
              className="w-[2rem] h-[2rem] rounded-lg hover:bg-theme-subtle text-theme-sub hover:text-theme-main transition-colors duration-150 cursor-pointer flex items-center justify-center active:scale-95 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
              aria-label={closeLabel}
            >
              <X className="w-4 h-4 stroke-[2]" />
            </button>
          </div>
        </div>

        {/* Content Body */}
        <div className={bodyClassName}>{children}</div>

        {/* Optional Footer */}
        {footer && (
          <div className="px-4 py-3 bg-theme-card border-t border-theme-subdued shrink-0">
            {footer}
          </div>
        )}
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
});

Modal.displayName = 'Modal';
