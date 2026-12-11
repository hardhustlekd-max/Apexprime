import React from 'react';
import { Download } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall.js';
import { Button } from './ui/index.js';

interface PWAInstallButtonProps {
  compact?: boolean;
  className?: string;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = React.memo(({
  compact = false,
  className = '',
}) => {
  const { canInstall, install } = usePWAInstall();

  if (!canInstall) return null;

  if (compact) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className={`w-[1.875rem] h-[1.875rem] rounded-xl bg-theme-primary-subtle text-theme-primary hover:bg-theme-primary hover:text-theme-primary-text flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent transition-colors cursor-pointer active:scale-95 ${className}`}
        title="Install App"
        aria-label="Install App"
      >
        <Download className="w-3.5 h-3.5" />
      </button>
    );
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => void install()}
      className={className}
      title="Install ApexTips on your device for instant resume"
    >
      <Download className="w-3.5 h-3.5 shrink-0" />
      <span>Install App</span>
    </Button>
  );
});
