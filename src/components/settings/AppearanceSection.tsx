import React from 'react';
import { Check, Moon, Sun } from 'lucide-react';
import { COLOR_THEMES } from '../../core/themeEngine.js';
import { AppLogo, AppLogoVariant } from '../ui/index.js';
import { SettingsSection } from './SettingsPrimitives.js';

export interface AppearanceSectionProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  activeThemeId: string;
  onSelectColorTheme: (themeId: string) => void;
}

export const AppearanceSection: React.FC<AppearanceSectionProps> = ({
  theme,
  onToggleTheme,
  activeThemeId,
  onSelectColorTheme,
}) => {
  const activeColorTheme = COLOR_THEMES.find((t) => t.id === activeThemeId) || COLOR_THEMES[0];

  return (
    <div className="space-y-6">
      <SettingsSection
        title="Display Mode"
        description="Choose between light and dark workspace surfaces."
      >
        <div className="p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(['light', 'dark'] as const).map((mode) => {
            const isActive = theme === mode;
            const isLight = mode === 'light';
            return (
              <button
                key={mode}
                type="button"
                onClick={() => theme !== mode && onToggleTheme()}
                className={`group rounded-xl p-3 text-left transition-[border-color,background-color] duration-150 cursor-pointer border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isActive
                    ? 'border-theme-primary bg-theme-primary-subtle/50'
                    : 'border-theme-subdued bg-theme-bg hover:border-theme'
                }`}
              >
                <div
                  className={`h-14 rounded-lg border p-2.5 flex flex-col justify-between mb-2.5 ${
                    isLight
                      ? 'bg-[#f7f8f9] border-black/10'
                      : 'bg-[#0b0d0e] border-white/10'
                  }`}
                  aria-hidden="true"
                >
                  <div className="flex items-center justify-between">
                    <span
                      className={`h-1.5 w-10 rounded-full ${
                        isLight ? 'bg-black/20' : 'bg-white/25'
                      }`}
                    />
                    <span
                      className="h-2 w-6 rounded-full"
                      style={{ backgroundColor: activeColorTheme.previewColors.primary }}
                    />
                  </div>
                  <div
                    className={`rounded-md p-1.5 flex items-center gap-1.5 ${
                      isLight ? 'bg-white border border-black/5' : 'bg-[#171b1e] border border-white/5'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-14 rounded-full ${
                        isLight ? 'bg-black/15' : 'bg-white/20'
                      }`}
                    />
                    <span
                      className={`h-1.5 w-8 rounded-full ml-auto ${
                        isLight ? 'bg-black/10' : 'bg-white/10'
                      }`}
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {isLight ? (
                      <Sun className="w-4 h-4 text-theme-sub shrink-0" />
                    ) : (
                      <Moon className="w-4 h-4 text-theme-sub shrink-0" />
                    )}
                    <span className="text-sm font-semibold text-theme-main">
                      {isLight ? 'Light' : 'Dark'}
                    </span>
                  </div>
                  {isActive && (
                    <span className="w-5 h-5 rounded-full bg-theme-primary text-theme-primary-text flex items-center justify-center shrink-0">
                      <Check className="w-3 h-3 stroke-[3]" />
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title="Color Palette"
        description="Select the accent color and matched surface tint applied across the app."
      >
        <div className="p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
          {COLOR_THEMES.map((t) => {
            const isSelected = activeThemeId === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onSelectColorTheme(t.id)}
                className={`text-left rounded-xl overflow-hidden border transition-[border-color,background-color] duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent ${
                  isSelected
                    ? 'border-theme-primary bg-theme-primary-subtle/40'
                    : 'border-theme-subdued bg-theme-bg hover:border-theme'
                }`}
              >
                <div
                  className="h-1 w-full"
                  style={{ backgroundColor: t.previewColors.primary }}
                  aria-hidden="true"
                />
                <div className="p-3.5 space-y-2.5">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <AppLogo
                        variant={t.id as AppLogoVariant}
                        mode={theme}
                        size={30}
                        title={`${t.name} (${theme} mode crest)`}
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-theme-main truncate">
                          {t.name}
                        </div>
                        <div className="text-xs text-theme-sub truncate">{t.tagline}</div>
                      </div>
                    </div>
                    {isSelected && (
                      <span className="w-5 h-5 rounded-full bg-theme-primary text-theme-primary-text flex items-center justify-center shrink-0 mt-0.5">
                        <Check className="w-3 h-3 stroke-[3]" />
                      </span>
                    )}
                  </div>

                  {/* Swatch preview: canvas + card + accent dot (section 3.8) */}
                  <div
                    className="rounded-lg border border-black/10 p-2"
                    style={{
                      backgroundColor:
                        theme === 'dark' ? t.previewColors.surfaceDark : t.previewColors.surfaceLight,
                    }}
                    aria-hidden="true"
                  >
                    <div
                      className="rounded-md border border-black/5 p-2 flex items-center justify-between gap-2"
                      style={{
                        backgroundColor:
                          theme === 'dark' ? t.previewColors.cardDark : t.previewColors.cardLight,
                      }}
                    >
                      <span className="h-1.5 w-12 rounded-full bg-black/15 dark:bg-white/20" />
                      <span
                        className="w-3 h-3 rounded-full shrink-0"
                        style={{ backgroundColor: t.previewColors.primary }}
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-1.5" aria-hidden="true">
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/10"
                        style={{ backgroundColor: t.previewColors.primary }}
                      />
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/10"
                        style={{ backgroundColor: t.previewColors.modelPick }}
                      />
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/10"
                        style={{ backgroundColor: t.previewColors.surfaceDark }}
                      />
                      <span
                        className="w-3.5 h-3.5 rounded-full border border-black/10"
                        style={{ backgroundColor: t.previewColors.surfaceLight }}
                      />
                    </div>
                    <span className="text-2xs font-medium text-theme-dim truncate">
                      {t.accentName}
                    </span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </SettingsSection>
    </div>
  );
};
