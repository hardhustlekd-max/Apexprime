export type ThemeMode = 'light' | 'dark';

export interface ColorTheme {
  id: 'opta-emerald' | 'champions-crimson' | 'ballon-gold' | 'volt-lime';
  name: string;
  tagline: string;
  description: string;
  accentHex: string;
  accentHoverHex: string;
  accentName: string;
  modelPickHex: string;
  modelPickName: string;
  liveHex: string;
  badgeBg: string;
  colorways: string[];
  previewColors: {
    primary: string;
    hover: string;
    gradient: string;
    live: string;
    modelPick: string;
    surfaceDark: string;
    surfaceLight: string;
    cardDark: string;
    cardLight: string;
  };
}

export const COLOR_THEMES: ColorTheme[] = [
  {
    id: 'opta-emerald',
    name: 'Opta Kinetic Emerald',
    tagline: 'Emerald & Slate',
    description: 'Clean emerald accents on crisp obsidian slate in dark mode and high-opacity alabaster white surfaces in light mode.',
    accentHex: '#00DC82',
    accentHoverHex: '#2BFFAD',
    accentName: 'Emerald',
    modelPickHex: '#00C389',
    modelPickName: 'Deep Mint',
    liveHex: '#DC2626',
    badgeBg: 'bg-theme-primary-subtle text-theme-primary',
    colorways: ['Obsidian Pitch', 'Alabaster Light', 'Emerald', 'Signal Crimson'],
    previewColors: {
      primary: '#00DC82',
      hover: '#2BFFAD',
      gradient: '#00DC82',
      live: '#DC2626',
      modelPick: '#00C389',
      surfaceDark: '#060A08',
      surfaceLight: '#F3F6F4',
      cardDark: '#0D1511',
      cardLight: '#FFFFFF',
    },
  },
  {
    id: 'champions-crimson',
    name: 'Champions Crimson & Mint',
    tagline: 'Matchday Contrast',
    description: 'Crisp matchday crimson accents paired with mint model highlights and solid high-contrast stadium slate surfaces.',
    accentHex: '#FF4D6D',
    accentHoverHex: '#FF6B85',
    accentName: 'Crimson',
    modelPickHex: '#00E599',
    modelPickName: 'Mint',
    liveHex: '#DC2626',
    badgeBg: 'bg-theme-primary-subtle text-theme-primary',
    colorways: ['Midnight Arena', 'Cool Stadium Mist', 'Matchday Crimson', 'Mint'],
    previewColors: {
      primary: '#FF4D6D',
      hover: '#FF6B85',
      gradient: '#FF4D6D',
      live: '#DC2626',
      modelPick: '#00E599',
      surfaceDark: '#07090E',
      surfaceLight: '#F3F5F9',
      cardDark: '#0F1521',
      cardLight: '#FFFFFF',
    },
  },
  {
    id: 'ballon-gold',
    name: "Ballon d'Or Gold & Jade",
    tagline: 'Amber Gold & Jade',
    description: 'Clean solar gold accents and crisp warm ivory or dark onyx surfaces paired with jade prediction metrics.',
    accentHex: '#FACC15',
    accentHoverHex: '#FDE047',
    accentName: 'Solar Gold',
    modelPickHex: '#10B981',
    modelPickName: 'Jade',
    liveHex: '#DC2626',
    badgeBg: 'bg-theme-primary-subtle text-theme-primary',
    colorways: ['Obsidian Onyx', 'Warm Ivory', 'Solar Gold', 'Jade'],
    previewColors: {
      primary: '#FACC15',
      hover: '#FDE047',
      gradient: '#FACC15',
      live: '#DC2626',
      modelPick: '#10B981',
      surfaceDark: '#070907',
      surfaceLight: '#F6F3EC',
      cardDark: '#101511',
      cardLight: '#FFFFFF',
    },
  },
  {
    id: 'volt-lime',
    name: 'Volt Lime Pro',
    tagline: 'Volt & Carbon',
    description: 'High-contrast volt lime accents over solid carbon surfaces in dark mode and technical sage white in light mode.',
    accentHex: '#CCFF00',
    accentHoverHex: '#E5FF4F',
    accentName: 'Electric Volt',
    modelPickHex: '#00C389',
    modelPickName: 'Deep Mint',
    liveHex: '#DC2626',
    badgeBg: 'bg-theme-primary-subtle text-theme-primary',
    colorways: ['Carbon', 'Technical Mist', 'Electric Volt', 'Signal Crimson'],
    previewColors: {
      primary: '#CCFF00',
      hover: '#E5FF4F',
      gradient: '#CCFF00',
      live: '#DC2626',
      modelPick: '#00C389',
      surfaceDark: '#070907',
      surfaceLight: '#F2F5F0',
      cardDark: '#10160E',
      cardLight: '#FFFFFF',
    },
  },
];

export const DEFAULT_COLOR_THEME_ID = 'opta-emerald';

export function getSavedThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {}
  return 'dark';
}

export function getActiveColorThemeId(): string {
  if (typeof window === 'undefined') return DEFAULT_COLOR_THEME_ID;
  try {
    const stored = localStorage.getItem('app_color_theme');
    if (stored && COLOR_THEMES.some((t) => t.id === stored)) {
      return stored;
    }
  } catch {}
  return DEFAULT_COLOR_THEME_ID;
}

const META_BG_BY_THEME: Record<string, { dark: string; light: string }> = {
  'opta-emerald': { dark: '#0b0d0e', light: '#f7f8f9' },
  'champions-crimson': { dark: '#0b0c10', light: '#f7f8fa' },
  'ballon-gold': { dark: '#0c0c0b', light: '#f8f7f4' },
  'volt-lime': { dark: '#0b0d0a', light: '#f6f8f5' },
};

/**
 * Unified Theme Application across <html>, <body>, and theme-color meta tag.
 */
export function applyTheme(options: { mode?: ThemeMode; colorTheme?: string }): { mode: ThemeMode; colorTheme: string } {
  if (typeof window === 'undefined') return { mode: 'dark', colorTheme: DEFAULT_COLOR_THEME_ID };

  const currentMode = getSavedThemeMode();
  const currentColor = getActiveColorThemeId();

  const mode: ThemeMode = options.mode === 'light' || options.mode === 'dark' ? options.mode : currentMode;
  const colorTheme = options.colorTheme && COLOR_THEMES.some((t) => t.id === options.colorTheme) ? options.colorTheme : currentColor;

  try {
    localStorage.setItem('theme', mode);
    localStorage.setItem('app_color_theme', colorTheme);
  } catch {}

  const root = document.documentElement;
  root.setAttribute('data-theme', mode);
  root.setAttribute('data-color-theme', colorTheme);
  root.style.colorScheme = mode;
  if (mode === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }

  if (document.body) {
    const body = document.body;
    body.setAttribute('data-theme', mode);
    body.setAttribute('data-color-theme', colorTheme);
    body.style.colorScheme = mode;
    if (mode === 'dark') {
      body.classList.add('dark');
    } else {
      body.classList.remove('dark');
    }
  }

  const metaTheme = document.getElementById('meta-theme-color');
  if (metaTheme) {
    const palette = META_BG_BY_THEME[colorTheme] || META_BG_BY_THEME['opta-emerald'];
    metaTheme.setAttribute('content', mode === 'dark' ? palette.dark : palette.light);
  }

  window.dispatchEvent(new CustomEvent('app-theme-mode-changed', { detail: { mode, effectiveTheme: mode } }));
  window.dispatchEvent(new CustomEvent('app-color-theme-changed', { detail: colorTheme }));

  return { mode, colorTheme };
}

export function setThemeMode(mode: ThemeMode): 'light' | 'dark' {
  const res = applyTheme({ mode });
  return res.mode;
}

export function applyColorTheme(themeId: string) {
  applyTheme({ colorTheme: themeId });
}
