import type { ManifestData } from '../types';
import { getActivePathId, getCompletedSet, getLastChapter, setActivePathId } from '../state/progress';
import { mountHarnessBlueprint } from '../components/HarnessBlueprint';

export function renderHomeView(root: HTMLElement, manifest: ManifestData): () => void {
  const completed = getCompletedSet();
  const lastSlug = getLastChapter();
  const lastChapter = lastSlug ? manifest.chapters.find((c) => c.slug === lastSlug) : null;
  let activePathId = getActivePathId();

  // Smart "Up Next" resolution:
  // 1. If the last visited chapter isn't completed yet, resume it.
  // 2. If it IS completed, advance to the next uncompleted chapter after it (wrapping if needed).
  // 3. Otherwise fall back to the first uncompleted chapter (Ch. 00 for brand-new readers).
  const lastIdx = lastChapter ? manifest.chapters.findIndex((c) => c.slug === lastChapter.slug) : -1;
  let upNextChapter = manifest.chapters[0];
  if (lastChapter && !completed.has(lastChapter.slug)) {
    upNextChapter = lastChapter;
  } else if (lastIdx >= 0) {
    upNextChapter =
      manifest.chapters.slice(lastIdx + 1).find((c) => !completed.has(c.slug)) ||
      manifest.chapters.find((c) => !completed.has(c.slug)) ||
      lastChapter ||
      manifest.chapters[0];
  } else {
    upNextChapter = manifest.chapters.find((c) => !completed.has(c.slug)) || manifest.chapters[0];
  }

  const allCompleted = completed.size >= manifest.chapters.length && manifest.chapters.length > 0;
  const isReturningReader = completed.size > 0 || Boolean(lastChapter);

  const primaryCtaHref = allCompleted
    ? '#/roadmap'
    : upNextChapter
      ? `#/chapter/${upNextChapter.slug}`
      : '#/chapter/00-start-here-what-is-an-agent-harness';
  const primaryCtaLabel = allCompleted
    ? 'All 42 Chapters Complete · View Roadmap →'
    : lastChapter && !completed.has(lastChapter.slug)
      ? `Continue: Ch. ${lastChapter.num} ${lastChapter.title}`
      : completed.size > 0 && upNextChapter
        ? `Up Next: Ch. ${upNextChapter.num} ${upNextChapter.title}`
        : 'Start at Chapter 00 →';

  // Active module for Goal-Gradient momentum strip & smart default accordion state
  const activeModuleId = upNextChapter?.moduleId || manifest.modules[0]?.id;
  const activeMod = manifest.modules.find((m) => m.id === activeModuleId) || manifest.modules[0];
  const activeModChapters = manifest.chapters.filter((c) => c.moduleId === activeMod.id);
  const activeModDone = activeModChapters.filter((c) => completed.has(c.slug)).length;
  const activeModPct = activeModChapters.length > 0 ? Math.round((activeModDone / activeModChapters.length) * 100) : 0;
  const activeModRemaining = activeModChapters.length - activeModDone;

  const defaultOpenModules = new Set<string>(
    isReturningReader
      ? [activeModuleId]
      : [manifest.modules[0]?.id, manifest.modules[1]?.id].filter(Boolean)
  );

  root.innerHTML = `
    <main class="container">
      <section class="hero">
        <div>
          <div class="hero-eyebrow">
            <span class="hero-eyebrow-dot"></span>
            <span>Interactive Field Guide · Zero Prerequisites</span>
          </div>
          <h1 id="page-heading" tabindex="-1" class="hero-title">
            Understand how modern AI coding agents <em>actually work</em>.
          </h1>
          <p class="hero-subtitle">
            An interactive, beginner-friendly textbook exploring the software wrapped around language models, from streaming tool loops and KV prompt caches to OS sandboxes, subagent swarms, and evaluation benchmarks.
          </p>
          <div class="formula-banner" aria-label="Core formula">
            <span class="formula-pill">AI Agent</span>
            <span class="formula-eq">=</span>
            <span class="formula-pill">Language Model</span>
            <span class="formula-eq">+</span>
            <span class="formula-pill is-accent">Agent Harness</span>
          </div>
          <div class="hero-actions">
            <a class="btn-primary" href="${primaryCtaHref}">${primaryCtaLabel}</a>
            <a class="btn-secondary" href="#/labs">Try ${manifest.stats.totalLabs} Interactive Labs</a>
          </div>
          ${
            isReturningReader
              ? `<div class="momentum-card" aria-label="Current module progress">
                  <div class="momentum-top">
                    <span class="momentum-label">
                      <span class="momentum-dot" style="background:${activeMod.accent}"></span>
                      Module ${activeMod.number}: ${activeMod.title}
                    </span>
                    <span class="momentum-count">
                      ${
                        activeModRemaining === 0
                          ? `✓ All ${activeModChapters.length} chapters done`
                          : `${activeModDone}/${activeModChapters.length} done · ${activeModRemaining} left`
                      }
                    </span>
                  </div>
                  <div class="mini-progress-track" role="progressbar" aria-valuenow="${activeModPct}" aria-valuemin="0" aria-valuemax="100">
                    <div class="mini-progress-fill" style="width:${activeModPct}%;background:${activeMod.accent};"></div>
                  </div>
                </div>`
              : ''
          }
          <div class="hero-stats">
            <div>
              <div class="stat-value">${manifest.stats.totalChapters}</div>
              <div class="stat-label">Deep Chapters</div>
            </div>
            <div>
              <div class="stat-value">${Math.round(manifest.stats.totalWords / 1000)}k+</div>
              <div class="stat-label">Plain-English Words</div>
            </div>
            <div>
              <div class="stat-value">${manifest.stats.totalLabs}</div>
              <div class="stat-label">Live Simulators</div>
            </div>
            <div>
              <div class="stat-value">${manifest.stats.totalGlossaryTerms}</div>
              <div class="stat-label">Glossary Terms</div>
            </div>
          </div>
        </div>
        <div id="hero-blueprint-mount"></div>
      </section>

      <section class="section-block" aria-labelledby="paths-heading">
        <div class="section-header">
          <div>
            <h2 id="paths-heading" class="section-title">Choose a Reading Path</h2>
            <p class="section-subtitle">Click a path to highlight its chapters below, or read straight through from Module 0 to Module 7.</p>
          </div>
          <button type="button" class="btn-ghost btn-sm" id="clear-path-btn" style="display:none;">Show All Chapters</button>
        </div>
        <div class="paths-grid" id="paths-grid">
          ${manifest.readingPaths
            .map(
              (rp) => `
            <button type="button" class="path-card" data-path-id="${rp.id}">
              <div class="path-card-top">
                <span class="path-title">${rp.title}</span>
                <span class="path-count">${rp.chapterNums.length} chapters</span>
              </div>
              <p class="path-goal">${rp.goal}</p>
              <div class="path-nums">
                ${rp.chapterNums.map((n) => `<span class="path-num-tag">${n}</span>`).join('')}
              </div>
            </button>`
            )
            .join('')}
        </div>
      </section>

      <section class="section-block" aria-labelledby="curriculum-heading">
        <div class="section-header">
          <div>
            <h2 id="curriculum-heading" class="section-title">Full Curriculum Map</h2>
            <p class="section-subtitle">${manifest.stats.totalModules} modules · ${completed.size} of ${manifest.stats.totalChapters} chapters completed</p>
          </div>
          <button type="button" class="btn-ghost btn-sm" id="toggle-all-modules-btn">Expand all modules</button>
        </div>
        <div id="curriculum-modules">
          ${manifest.modules
            .map((mod) => {
              const modChapters = manifest.chapters.filter((c) => c.moduleId === mod.id);
              const doneInMod = modChapters.filter((c) => completed.has(c.slug)).length;
              const modPct = modChapters.length > 0 ? Math.round((doneInMod / modChapters.length) * 100) : 0;
              const isOpen = defaultOpenModules.has(mod.id);
              const modAllDone = doneInMod === modChapters.length && modChapters.length > 0;
              const modRemaining = modChapters.length - doneInMod;

              return `
              <details class="module-group home-module-accordion" data-module-id="${mod.id}" ${isOpen ? 'open' : ''}>
                <summary class="module-banner home-module-summary">
                  <div class="module-banner-main">
                    <div class="module-banner-left">
                      <span class="module-num-badge" style="background:${mod.accent}">Module ${mod.number}</span>
                      <h3 class="module-heading">${mod.title}</h3>
                    </div>
                    <p class="module-desc">${mod.subtitle}</p>
                  </div>
                  <div class="module-progress-meta">
                    <span class="module-progress-label ${modAllDone ? 'is-complete' : ''}">
                      ${
                        modAllDone
                          ? `✓ ${doneInMod}/${modChapters.length}`
                          : doneInMod > 0
                            ? `${doneInMod}/${modChapters.length} · ${modRemaining} left`
                            : `${modChapters.length} ${modChapters.length === 1 ? 'chapter' : 'chapters'}`
                      }
                    </span>
                    <div class="mini-progress-track is-compact" aria-hidden="true">
                      <div class="mini-progress-fill" style="width:${modPct}%;background:${mod.accent};"></div>
                    </div>
                  </div>
                </summary>
                <div class="chapters-grid">
                  ${modChapters
                    .map((ch) => {
                      const isDone = completed.has(ch.slug);
                      const isUpNext = upNextChapter?.slug === ch.slug && !isDone;
                      return `
                      <a class="chapter-card ${isUpNext ? 'is-up-next' : ''} ${isDone ? 'is-completed-card' : ''}" data-ch-num="${ch.num}" href="#/chapter/${ch.slug}">
                        <div>
                          <div class="chapter-card-meta">
                            <span class="chapter-num">Chapter ${ch.num}</span>
                            <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                              ${isUpNext ? '<span class="badge badge-up-next">Up Next</span>' : ''}
                              ${ch.labIds.length ? '<span class="badge badge-teal">Lab</span>' : ''}
                              ${isDone ? '<span class="badge badge-done">✓ Done</span>' : ''}
                            </div>
                          </div>
                          <h4 class="chapter-card-title">${ch.title}</h4>
                          <p class="chapter-card-summary">${ch.summary}</p>
                        </div>
                        <div class="chapter-card-footer">
                          <span>${ch.readingTime}</span>
                          <span>${isUpNext ? 'Start next →' : 'Read →'}</span>
                        </div>
                      </a>`;
                    })
                    .join('')}
                </div>
              </details>`;
            })
            .join('')}
        </div>
      </section>

      <section class="section-block" aria-labelledby="labs-heading">
        <div class="section-header">
          <div>
            <h2 id="labs-heading" class="section-title">Hands-On Harness Simulators</h2>
            <p class="section-subtitle">Experiment directly with loops, caching, compaction, OS sandboxes, subagents, and evaluation math.</p>
          </div>
          <a class="btn-ghost btn-sm" href="#/labs">Open All Labs →</a>
        </div>
        <div class="labs-grid">
          ${manifest.labs
            .map(
              (lab) => `
            <a class="lab-showcase-card" href="#/chapter/${lab.chapterSlug}?lab=${lab.id}">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                  <span class="badge badge-teal">${lab.badge}</span>
                  <span class="chapter-num">Ch. ${lab.chapterNum}</span>
                </div>
                <h3 style="margin:0 0 8px;font-size:16.5px;">${lab.title}</h3>
                <p style="margin:0 0 14px;font-size:13.5px;color:var(--ink-secondary);">${lab.subtitle}</p>
              </div>
              <span style="font-size:13px;font-weight:600;color:var(--teal);">Launch in Chapter ${lab.chapterNum} →</span>
            </a>`
            )
            .join('')}
        </div>
      </section>
      <p style="margin-top:24px;font-size:12.5px;color:var(--ink-muted);text-align:center;">
        Vendor API endpoints, CLI flags, and protocol details verified against 2025–2026 specs as of November 2026.
      </p>
    </main>
  `;

  const cleanupBlueprint = mountHarnessBlueprint(root.querySelector('#hero-blueprint-mount')!);
  const clearBtn = root.querySelector<HTMLButtonElement>('#clear-path-btn')!;
  const toggleAllBtn = root.querySelector<HTMLButtonElement>('#toggle-all-modules-btn')!;
  const accordions = Array.from(root.querySelectorAll<HTMLDetailsElement>('.home-module-accordion'));

  const syncToggleAllLabel = () => {
    const allOpen = accordions.every((d) => d.open);
    toggleAllBtn.textContent = allOpen ? 'Collapse modules' : 'Expand all modules';
  };

  toggleAllBtn.addEventListener('click', () => {
    const allOpen = accordions.every((d) => d.open);
    accordions.forEach((d) => {
      d.open = !allOpen;
    });
    syncToggleAllLabel();
  });

  accordions.forEach((d) => {
    d.addEventListener('toggle', syncToggleAllLabel);
  });

  const syncPathSelection = () => {
    const activePath = manifest.readingPaths.find((r) => r.id === activePathId) || null;
    clearBtn.style.display = activePath ? 'inline-flex' : 'none';

    root.querySelectorAll<HTMLElement>('.path-card').forEach((card) => {
      card.classList.toggle('is-selected', card.dataset.pathId === activePathId);
    });

    const allowedNums = activePath ? new Set(activePath.chapterNums) : null;
    root.querySelectorAll<HTMLElement>('.chapter-card').forEach((card) => {
      const num = card.dataset.chNum || '';
      if (!allowedNums) {
        card.classList.remove('is-dimmed', 'is-highlighted');
      } else if (allowedNums.has(num)) {
        card.classList.remove('is-dimmed');
        card.classList.add('is-highlighted');
      } else {
        card.classList.add('is-dimmed');
        card.classList.remove('is-highlighted');
      }
    });

    // When a reading path is active, open every module containing path chapters so none are hidden
    if (allowedNums) {
      accordions.forEach((acc) => {
        const hasMatch = Array.from(acc.querySelectorAll<HTMLElement>('.chapter-card')).some((c) =>
          allowedNums.has(c.dataset.chNum || '')
        );
        acc.open = hasMatch;
      });
      syncToggleAllLabel();
    }
  };

  root.querySelectorAll<HTMLElement>('.path-card').forEach((card) => {
    card.addEventListener('click', () => {
      const id = card.dataset.pathId || null;
      activePathId = activePathId === id ? null : id;
      setActivePathId(activePathId);
      syncPathSelection();
    });
  });

  clearBtn.addEventListener('click', () => {
    activePathId = null;
    setActivePathId(null);
    accordions.forEach((acc) => {
      acc.open = defaultOpenModules.has(acc.dataset.moduleId || '');
    });
    syncPathSelection();
    syncToggleAllLabel();
  });

  syncPathSelection();
  syncToggleAllLabel();
  return cleanupBlueprint;
}
