import React from 'react';
import { AlertTriangle, CheckCircle2, Info, Trash2 } from 'lucide-react';
import { Button } from './Button.js';
import { Modal } from './Modal.js';

export type ConfirmModalVariant = 'primary' | 'warning' | 'danger';

export interface ConfirmModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  subtitle?: string;
  message: React.ReactNode;
  details?: React.ReactNode;
  confirmLabel?: string;
  confirmingLabel?: string;
  cancelLabel?: string;
  variant?: ConfirmModalVariant;
  icon?: React.ReactNode;
  confirmIcon?: React.ReactNode;
  isConfirming?: boolean;
  confirmDisabled?: boolean;
  zIndexClass?: string;
  children?: React.ReactNode;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = React.memo(({
  isOpen,
  onClose,
  onConfirm,
  title,
  subtitle,
  message,
  details,
  confirmLabel = 'Confirm',
  confirmingLabel,
  cancelLabel = 'Cancel',
  variant = 'primary',
  icon,
  confirmIcon,
  isConfirming = false,
  confirmDisabled = false,
  zIndexClass = 'z-[95]',
  children,
}) => {
  if (!isOpen) return null;

  const resolvedIcon =
    icon ??
    (variant === 'danger' ? (
      <Trash2 className="w-4 h-4 text-theme-danger" />
    ) : variant === 'warning' ? (
      <AlertTriangle className="w-4 h-4 text-theme-warning" />
    ) : (
      <Info className="w-4 h-4 text-theme-primary" />
    ));

  const buttonVariant = variant === 'danger' ? 'danger' : 'primary';

  const resolvedConfirmIcon =
    confirmIcon ??
    (variant === 'danger' ? (
      <Trash2 className="w-3.5 h-3.5 shrink-0" />
    ) : variant === 'warning' ? (
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
    ) : (
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
    ));

  const handleSafeClose = () => {
    if (!isConfirming) onClose();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleSafeClose}
      title={title}
      subtitle={subtitle}
      icon={resolvedIcon}
      maxWidth="max-w-md"
      mobileSheet
      zIndexClass={zIndexClass}
      closeOnEscape={!isConfirming}
      closeOnBackdropClick={!isConfirming}
      closeLabel={`Cancel ${title.toLowerCase()}`}
      bodyClassName="p-4 space-y-3 overflow-y-auto overscroll-contain"
      footer={
        <div className="flex items-center justify-end gap-2 w-full">
          <Button
            variant="secondary"
            size="sm"
            onClick={handleSafeClose}
            disabled={isConfirming}
          >
            {cancelLabel}
          </Button>
          <Button
            variant={buttonVariant}
            size="sm"
            onClick={() => void onConfirm()}
            disabled={isConfirming || confirmDisabled}
          >
            {resolvedConfirmIcon}
            <span>{isConfirming ? confirmingLabel || confirmLabel : confirmLabel}</span>
          </Button>
        </div>
      }
    >
      <div className="text-sm text-theme-sub leading-relaxed">{message}</div>

      {details && (
        <div className="px-3 py-2.5 rounded-xl bg-theme-subtle border border-theme-subdued text-xs text-theme-main tabular-nums">
          {details}
        </div>
      )}

      {children}
    </Modal>
  );
});

ConfirmModal.displayName = 'ConfirmModal';
