export type PaletteId =
  | 'ember'
  | 'ocean'
  | 'forest'
  | 'lavender'
  | 'sunrise'
  | 'graphite'
  | 'midnight'
  | 'abyss';

export type FontId = 'inter' | 'jakarta' | 'space' | 'newsreader' | 'plex' | 'mono';
export type TextSizeId = 'sm' | 'md' | 'lg';
export type ReadingWidthId = 'cozy' | 'wide';

export interface PaletteDef {
  id: PaletteId;
  name: string;
  subtitle: string;
  scheme: 'light' | 'dark';
  swatches: [string, string, string]; // [surface, accent, ink]
  mermaid: {
    background: string;
    primaryColor: string;
    primaryTextColor: string;
    primaryBorderColor: string;
    secondaryColor: string;
    secondaryBorderColor: string;
    tertiaryColor: string;
    lineColor: string;
    edgeLabelBackground: string;
    clusterBkg: string;
    clusterBorder: string;
    noteBkgColor: string;
  };
}

export interface FontDef {
  id: FontId;
  name: string;
  stack: string;
}

export interface AppearanceState {
  palette: PaletteId;
  font: FontId;
  textSize: TextSizeId;
  width: ReadingWidthId;
}

export const PALETTES: PaletteDef[] = [
  {
    id: 'ember',
    name: 'Ember',
    subtitle: 'Warm archival',
    scheme: 'light',
    swatches: ['#faf8f4', '#c85a17', '#181715'],
    mermaid: {
      background: '#f6f3ec',
      primaryColor: '#ffffff',
      primaryTextColor: '#181715',
      primaryBorderColor: '#c85a17',
      secondaryColor: '#eef8f6',
      secondaryBorderColor: '#0f766e',
      tertiaryColor: '#f1ede4',
      lineColor: '#57534e',
      edgeLabelBackground: '#faf8f4',
      clusterBkg: '#faf8f4',
      clusterBorder: '#d6d3cd',
      noteBkgColor: '#fef3c7',
    },
  },
  {
    id: 'ocean',
    name: 'Ocean',
    subtitle: 'Cool & calm',
    scheme: 'light',
    swatches: ['#f7faff', '#2563eb', '#0f172a'],
    mermaid: {
      background: '#f1f5fd',
      primaryColor: '#ffffff',
      primaryTextColor: '#0f172a',
      primaryBorderColor: '#2563eb',
      secondaryColor: '#ecfeff',
      secondaryBorderColor: '#0891b2',
      tertiaryColor: '#e8effc',
      lineColor: '#475569',
      edgeLabelBackground: '#f7faff',
      clusterBkg: '#f7faff',
      clusterBorder: '#cbd5e1',
      noteBkgColor: '#dbeafe',
    },
  },
  {
    id: 'forest',
    name: 'Forest',
    subtitle: 'Soft greens',
    scheme: 'light',
    swatches: ['#f6faf7', '#15803d', '#14261c'],
    mermaid: {
      background: '#eef6f0',
      primaryColor: '#ffffff',
      primaryTextColor: '#14261c',
      primaryBorderColor: '#15803d',
      secondaryColor: '#ecfdf5',
      secondaryBorderColor: '#0f766e',
      tertiaryColor: '#e4efe7',
      lineColor: '#4b6355',
      edgeLabelBackground: '#f6faf7',
      clusterBkg: '#f6faf7',
      clusterBorder: '#c5d9cb',
      noteBkgColor: '#dcfce7',
    },
  },
  {
    id: 'lavender',
    name: 'Lavender',
    subtitle: 'Gentle violet',
    scheme: 'light',
    swatches: ['#faf8ff', '#7c3aed', '#1e1633'],
    mermaid: {
      background: '#f4f0ff',
      primaryColor: '#ffffff',
      primaryTextColor: '#1e1633',
      primaryBorderColor: '#7c3aed',
      secondaryColor: '#f0fdfa',
      secondaryBorderColor: '#0d9488',
      tertiaryColor: '#ece6fc',
      lineColor: '#5b5275',
      edgeLabelBackground: '#faf8ff',
      clusterBkg: '#faf8ff',
      clusterBorder: '#d6cceb',
      noteBkgColor: '#ede9fe',
    },
  },
  {
    id: 'sunrise',
    name: 'Sunrise',
    subtitle: 'Warm amber',
    scheme: 'light',
    swatches: ['#fffbf3', '#d97706', '#291d0e'],
    mermaid: {
      background: '#faf3e4',
      primaryColor: '#ffffff',
      primaryTextColor: '#291d0e',
      primaryBorderColor: '#d97706',
      secondaryColor: '#f0fdfa',
      secondaryBorderColor: '#0f766e',
      tertiaryColor: '#f5ead4',
      lineColor: '#6b573d',
      edgeLabelBackground: '#fffbf3',
      clusterBkg: '#fffbf3',
      clusterBorder: '#e2d2b5',
      noteBkgColor: '#fef3c7',
    },
  },
  {
    id: 'graphite',
    name: 'Graphite',
    subtitle: 'Neutral mono',
    scheme: 'light',
    swatches: ['#f8f8f9', '#27272a', '#18181b'],
    mermaid: {
      background: '#f1f1f4',
      primaryColor: '#ffffff',
      primaryTextColor: '#18181b',
      primaryBorderColor: '#3f3f46',
      secondaryColor: '#f4f4f5',
      secondaryBorderColor: '#52525b',
      tertiaryColor: '#e9e9ed',
      lineColor: '#52525b',
      edgeLabelBackground: '#f8f8f9',
      clusterBkg: '#f8f8f9',
      clusterBorder: '#d4d4d8',
      noteBkgColor: '#f4f4f5',
    },
  },
  {
    id: 'midnight',
    name: 'Midnight',
    subtitle: 'Dark mode',
    scheme: 'dark',
    swatches: ['#0b0e14', '#f59e0b', '#f1ede6'],
    mermaid: {
      background: '#10151e',
      primaryColor: '#1a2333',
      primaryTextColor: '#f1ede6',
      primaryBorderColor: '#f59e0b',
      secondaryColor: '#13262d',
      secondaryBorderColor: '#2dd4bf',
      tertiaryColor: '#1b2232',
      lineColor: '#94a3b8',
      edgeLabelBackground: '#131822',
      clusterBkg: '#121824',
      clusterBorder: '#334155',
      noteBkgColor: '#1e293b',
    },
  },
  {
    id: 'abyss',
    name: 'Abyss',
    subtitle: 'Dark violet',
    scheme: 'dark',
    swatches: ['#0d0b18', '#a78bfa', '#f3f0ff'],
    mermaid: {
      background: '#131024',
      primaryColor: '#1d1835',
      primaryTextColor: '#f3f0ff',
      primaryBorderColor: '#a78bfa',
      secondaryColor: '#13272e',
      secondaryBorderColor: '#2dd4bf',
      tertiaryColor: '#211c3a',
      lineColor: '#a59ec4',
      edgeLabelBackground: '#17132b',
      clusterBkg: '#151229',
      clusterBorder: '#3b3363',
      noteBkgColor: '#251f42',
    },
  },
];

export const FONTS: FontDef[] = [
  { id: 'inter', name: 'Inter', stack: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" },
  { id: 'jakarta', name: 'Plus Jakarta Sans', stack: "'Plus Jakarta Sans', 'Inter', -apple-system, sans-serif" },
  { id: 'space', name: 'Space Grotesk', stack: "'Space Grotesk', 'Inter', -apple-system, sans-serif" },
  { id: 'newsreader', name: 'Newsreader', stack: "'Newsreader', Georgia, 'Times New Roman', serif" },
  { id: 'plex', name: 'IBM Plex Serif', stack: "'IBM Plex Serif', Georgia, 'Times New Roman', serif" },
  { id: 'mono', name: 'JetBrains Mono', stack: "'JetBrains Mono', ui-monospace, SFMono-Regular, monospace" },
];

const APPEARANCE_KEY = 'he-appearance';
const LEGACY_SCHEME_KEY = 'color-scheme';

function getSystemScheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getDefaultPalette(): PaletteId {
  try {
    const legacy = localStorage.getItem(LEGACY_SCHEME_KEY);
    if (legacy === 'dark') return 'midnight';
    if (legacy === 'light') return 'ember';
  } catch {}
  return getSystemScheme() === 'dark' ? 'midnight' : 'ember';
}

export function getAppearanceState(): AppearanceState {
  const fallback: AppearanceState = {
    palette: getDefaultPalette(),
    font: 'inter',
    textSize: 'md',
    width: 'cozy',
  };
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AppearanceState>;
    const validPalette = PALETTES.some((p) => p.id === parsed.palette) ? (parsed.palette as PaletteId) : fallback.palette;
    const validFont = FONTS.some((f) => f.id === parsed.font) ? (parsed.font as FontId) : fallback.font;
    const validSize: TextSizeId =
      parsed.textSize === 'sm' || parsed.textSize === 'md' || parsed.textSize === 'lg' ? parsed.textSize : 'md';
    const validWidth: ReadingWidthId = parsed.width === 'cozy' || parsed.width === 'wide' ? parsed.width : 'cozy';
    return { palette: validPalette, font: validFont, textSize: validSize, width: validWidth };
  } catch {
    return fallback;
  }
}

export function getActivePalette(): PaletteDef {
  const { palette } = getAppearanceState();
  return PALETTES.find((p) => p.id === palette) || PALETTES[0];
}

export function getEffectiveScheme(): 'light' | 'dark' {
  return getActivePalette().scheme;
}

function applyAppearanceToDom(state: AppearanceState, emitThemeChange = true): void {
  const pal = PALETTES.find((p) => p.id === state.palette) || PALETTES[0];
  const root = document.documentElement;
  root.dataset.palette = state.palette;
  root.dataset.font = state.font;
  root.dataset.textSize = state.textSize;
  root.dataset.width = state.width;

  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = pal.scheme;
  }

  if (emitThemeChange) {
    window.dispatchEvent(
      new CustomEvent('theme-change', {
        detail: { scheme: pal.scheme, palette: state.palette, state },
      })
    );
  }
}

export function updateAppearance(patch: Partial<AppearanceState>): AppearanceState {
  const prev = getAppearanceState();
  const next: AppearanceState = { ...prev, ...patch };
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
    const pal = PALETTES.find((p) => p.id === next.palette) || PALETTES[0];
    localStorage.setItem(LEGACY_SCHEME_KEY, pal.scheme);
  } catch {}
  const paletteChanged = prev.palette !== next.palette;
  applyAppearanceToDom(next, paletteChanged);
  window.dispatchEvent(new CustomEvent('appearance-change', { detail: next }));
  return next;
}

export function resetAppearance(): AppearanceState {
  try {
    localStorage.removeItem(APPEARANCE_KEY);
    localStorage.removeItem(LEGACY_SCHEME_KEY);
  } catch {}
  const fresh = getAppearanceState();
  applyAppearanceToDom(fresh, true);
  window.dispatchEvent(new CustomEvent('appearance-change', { detail: fresh }));
  return fresh;
}

export function toggleColorScheme(): void {
  const current = getEffectiveScheme();
  updateAppearance({ palette: current === 'dark' ? 'ember' : 'midnight' });
}

export function initThemeSync(): void {
  applyAppearanceToDom(getAppearanceState(), false);

  window.addEventListener('storage', (event) => {
    if (event.key === APPEARANCE_KEY || event.key === LEGACY_SCHEME_KEY) {
      const next = getAppearanceState();
      applyAppearanceToDom(next, true);
      window.dispatchEvent(new CustomEvent('appearance-change', { detail: next }));
    }
  });

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    try {
      if (!localStorage.getItem(APPEARANCE_KEY)) {
        const next = getAppearanceState();
        applyAppearanceToDom(next, true);
        window.dispatchEvent(new CustomEvent('appearance-change', { detail: next }));
      }
    } catch {}
  });
}
