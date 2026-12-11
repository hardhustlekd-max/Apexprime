import React from 'react';
import { WifiOff } from 'lucide-react';
import { useOnlineStatus } from '../hooks/useOnlineStatus.js';

export const OfflineIndicator: React.FC = React.memo(() => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-theme-card-elevated border-b border-theme-subdued px-3 py-1.5 text-xs font-medium text-theme-warning flex items-center justify-center gap-2 font-sans"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>Offline mode — showing cached workspace &amp; matches</span>
    </div>
  );
});
