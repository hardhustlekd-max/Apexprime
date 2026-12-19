import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';

export interface TeamProfileTarget {
  teamName: string;
  badge?: string;
  leagueCode?: string;
  leagueName?: string;
  fixtureId?: string;
}

interface TeamProfileContextValue {
  isOpen: boolean;
  activeTarget: TeamProfileTarget | null;
  stackDepth: number;
  canGoBack: boolean;
  openTeamProfile: (target: TeamProfileTarget) => void;
  goBackTeamProfile: () => void;
  closeTeamProfile: () => void;
}

const NOOP = () => {};

const DEFAULT_CONTEXT: TeamProfileContextValue = {
  isOpen: false,
  activeTarget: null,
  stackDepth: 0,
  canGoBack: false,
  openTeamProfile: NOOP,
  goBackTeamProfile: NOOP,
  closeTeamProfile: NOOP,
};

const TeamProfileContext = createContext<TeamProfileContextValue>(DEFAULT_CONTEXT);

export interface TeamProfileProviderProps {
  children: React.ReactNode;
  onOpen?: (target: TeamProfileTarget) => void;
  onClose?: () => void;
}

export const TeamProfileProvider: React.FC<TeamProfileProviderProps> = ({
  children,
  onOpen,
  onClose,
}) => {
  const [stack, setStack] = useState<TeamProfileTarget[]>([]);

  const openTeamProfile = useCallback(
    (target: TeamProfileTarget) => {
      const cleanName = (target.teamName || '').trim();
      if (!cleanName) return;

      const normalizedTarget: TeamProfileTarget = {
        ...target,
        teamName: cleanName,
      };

      setStack((prev) => {
        const top = prev[prev.length - 1];
        if (
          top &&
          top.teamName.toLowerCase() === cleanName.toLowerCase() &&
          (top.leagueCode || '') === (normalizedTarget.leagueCode || '')
        ) {
          return [...prev.slice(0, -1), { ...top, ...normalizedTarget }];
        }
        // Cap navigation history stack at 10 entries
        const next = [...prev, normalizedTarget];
        return next.length > 10 ? next.slice(next.length - 10) : next;
      });

      onOpen?.(normalizedTarget);
    },
    [onOpen]
  );

  const goBackTeamProfile = useCallback(() => {
    setStack((prev) => {
      if (prev.length <= 1) {
        onClose?.();
        return [];
      }
      return prev.slice(0, -1);
    });
  }, [onClose]);

  const closeTeamProfile = useCallback(() => {
    setStack([]);
    onClose?.();
  }, [onClose]);

  const activeTarget = stack.length > 0 ? stack[stack.length - 1] : null;

  const value = useMemo<TeamProfileContextValue>(
    () => ({
      isOpen: stack.length > 0,
      activeTarget,
      stackDepth: stack.length,
      canGoBack: stack.length > 1,
      openTeamProfile,
      goBackTeamProfile,
      closeTeamProfile,
    }),
    [stack.length, activeTarget, openTeamProfile, goBackTeamProfile, closeTeamProfile]
  );

  return (
    <TeamProfileContext.Provider value={value}>
      {children}
    </TeamProfileContext.Provider>
  );
};

export function useTeamProfile(): TeamProfileContextValue {
  return useContext(TeamProfileContext);
}
