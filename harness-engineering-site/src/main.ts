import 'katex/dist/katex.min.css';
import './styles/tokens.css';
import './styles/main.css';

import type { ManifestData, SearchItem } from './types';
import { initThemeSync } from './components/ThemeToggle';
import { initAppearanceMenu } from './components/AppearanceMenu';
import { initCommandPalette } from './components/CommandPalette';
import { initScrollProgressFallback, runWithViewTransition } from './utils/modernDom';
import { getCompletedSet } from './state/progress';
import { renderHomeView } from './views/HomeView';
import { loadChapterData, renderChapterView } from './views/ChapterView';
import { loadGlossaryData, renderGlossaryView, renderLabsView, renderRoadmapView } from './views/OtherViews';

let manifest: ManifestData;
let searchItems: SearchItem[] = [];
let activeCleanup: () => void = () => {};

function parseHash(): { path: string; params: URLSearchParams } {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [pathPart, queryPart] = raw.split('?');
  return {
    path: pathPart || '/',
    params: new URLSearchParams(queryPart || ''),
  };
}

function renderShell(app: HTMLElement): HTMLElement {
  app.innerHTML = `
    <header class="site-header">
      <a class="brand-link" href="#/">
        <span class="brand-mark">HE</span>
        <span class="brand-text">
          <span class="brand-title">Harness Engineering</span>
          <span class="brand-subtitle">AI Agent Field Guide</span>
        </span>
      </a>
      <nav class="header-nav header-nav-pill" aria-label="Primary navigation">
        <a class="nav-link" data-nav="/" href="#/">
          <svg class="nav-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"></path>
          </svg>
          <span>Guide</span>
        </a>
        <a class="nav-link" data-nav="/roadmap" href="#/roadmap">
          <svg class="nav-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="6" cy="19" r="3"></circle>
            <path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"></circle>
            <circle cx="18" cy="5" r="3"></circle>
          </svg>
          <span>Roadmap</span>
        </a>
        <a class="nav-link" data-nav="/glossary" href="#/glossary">
          <svg class="nav-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
          </svg>
          <span>Glossary</span>
        </a>
        <a class="nav-link" data-nav="/labs" href="#/labs">
          <svg class="nav-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10 2v7.31"></path>
            <path d="M14 9.3V1.99"></path>
            <path d="M8.5 2h7"></path>
            <path d="M14 9.3a6.5 6.5 0 1 1-4 0"></path>
            <path d="M5.52 16h12.96"></path>
          </svg>
          <span>Interactive Labs</span>
        </a>
      </nav>
      <div class="header-actions">
        <button type="button" class="search-trigger" id="header-search-btn" aria-label="Search study guide">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"></circle>
            <path d="m21 21-4.3-4.3"></path>
          </svg>
          <span class="search-label">Search</span>
          <kbd>⌘K</kbd>
        </button>
        <a class="progress-pill" id="header-progress-pill" href="#/roadmap" title="View roadmap">0/42</a>
        <button type="button" class="appearance-trigger" id="header-appearance-btn" aria-label="Customize appearance">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"></circle>
            <circle cx="17.5" cy="10.5" r=".5" fill="currentColor"></circle>
            <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"></circle>
            <circle cx="6.5" cy="12.5" r=".5" fill="currentColor"></circle>
            <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"></path>
          </svg>
          <span class="appearance-label">Appearance</span>
        </button>
      </div>
    </header>
    <div id="view-outlet"></div>
  `;
  return app.querySelector<HTMLElement>('#view-outlet')!;
}

function updateHeaderNav(path: string): void {
  document.querySelectorAll<HTMLElement>('.nav-link').forEach((link) => {
    const target = link.dataset.nav || '/';
    const isActive = target === '/' ? path === '/' || path.startsWith('/chapter/') : path === target;
    link.classList.toggle('is-active', isActive);
  });

  const pill = document.getElementById('header-progress-pill');
  if (pill && manifest) {
    const done = getCompletedSet().size;
    const total = manifest.stats.totalChapters;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    pill.textContent = `${done}/${total}`;
    pill.style.setProperty('--progress-pct', `${pct}%`);
    pill.title = `${done} of ${total} chapters completed (${pct}%) — View roadmap`;
  }
}

async function renderRoute(outlet: HTMLElement, withTransition: boolean): Promise<void> {
  const { path, params } = parseHash();

  let chapterData = null;
  let glossaryData = null;
  if (path.startsWith('/chapter/')) {
    const slug = path.replace('/chapter/', '');
    chapterData = await loadChapterData(slug);
  } else if (path === '/glossary') {
    glossaryData = await loadGlossaryData();
  }

  const swap = () => {
    activeCleanup();
    activeCleanup = () => {};
    updateHeaderNav(path);

    if (path.startsWith('/chapter/')) {
      activeCleanup = renderChapterView(outlet, manifest, chapterData, params);
      document.title = chapterData
        ? `${chapterData.num}. ${chapterData.title} — Harness Engineering`
        : 'Harness Engineering';
    } else if (path === '/roadmap') {
      activeCleanup = renderRoadmapView(outlet, manifest);
      document.title = 'Curriculum Roadmap — Harness Engineering';
    } else if (path === '/labs') {
      activeCleanup = renderLabsView(outlet, manifest);
      document.title = 'Interactive Labs — Harness Engineering';
    } else if (path === '/glossary') {
      activeCleanup = renderGlossaryView(outlet, manifest, glossaryData || [], params);
      document.title = 'Plain-English Glossary — Harness Engineering';
    } else {
      activeCleanup = renderHomeView(outlet, manifest);
      document.title = 'AI Agent Harness Engineering — Interactive Study Guide';
    }

    if (!params.get('section') && !params.get('lab') && !params.get('term')) {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    }
  };

  if (withTransition) {
    await runWithViewTransition(swap);
  } else {
    swap();
  }
}

async function bootstrap(): Promise<void> {
  initThemeSync();
  initScrollProgressFallback();

  const [manifestRes, searchRes] = await Promise.all([
    fetch('./data/manifest.json'),
    fetch('./data/search-index.json'),
  ]);
  manifest = (await manifestRes.json()) as ManifestData;
  searchItems = (await searchRes.json()) as SearchItem[];

  const app = document.getElementById('app')!;
  const outlet = renderShell(app);

  const palette = initCommandPalette(
    () => searchItems,
    (route) => {
      window.location.hash = route;
    }
  );

  document.getElementById('header-search-btn')?.addEventListener('click', () => palette.open());
  const appearanceBtn = document.getElementById('header-appearance-btn') as HTMLButtonElement | null;
  if (appearanceBtn) {
    initAppearanceMenu(appearanceBtn);
  }

  window.addEventListener('progress-change', () => updateHeaderNav(parseHash().path));
  window.addEventListener('hashchange', () => {
    void renderRoute(outlet, true);
  });

  await renderRoute(outlet, false);
}

void bootstrap();
