import React from 'react';
import { useTeamProfile } from '../../core/teamProfileContext.js';

export interface TeamNameProps {
  name: string;
  badge?: string;
  leagueCode?: string;
  leagueName?: string;
  fixtureId?: string;
  className?: string;
  disabled?: boolean;
  title?: string;
  children?: React.ReactNode;
}

/**
 * Accessible clickable team name trigger (`<span role="button">`) safe to nest
 * inside interactive match cards/rows (`Card`, `div[role="button"]`, `<tr>`) without
 * creating invalid nested `<button>` elements or bubbling click events to the parent.
 */
export const TeamName: React.FC<TeamNameProps> = React.memo(({
  name,
  badge,
  leagueCode,
  leagueName,
  fixtureId,
  className = '',
  disabled = false,
  title,
  children,
}) => {
  const { openTeamProfile } = useTeamProfile();
  const cleanName = (name || '').trim();
  const isInteractive = !disabled && cleanName.length > 0;

  if (!isInteractive) {
    return (
      <span className={className} title={title}>
        {children ?? name}
      </span>
    );
  }

  const handleOpen = (e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    openTeamProfile({
      teamName: cleanName,
      badge,
      leagueCode,
      leagueName,
      fixtureId,
    });
  };

  return (
    <span
      role="button"
      tabIndex={0}
      title={title ?? `View ${cleanName} full profile`}
      aria-label={`View ${cleanName} team information`}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleOpen(e);
        }
      }}
      className={`cursor-pointer hover:text-theme-primary hover:underline decoration-theme-primary/50 underline-offset-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent rounded-sm ${className}`}
    >
      {children ?? name}
    </span>
  );
});

TeamName.displayName = 'TeamName';
