import type { ChapterDetail, ManifestData } from '../types';
import { getCompletedSet, getZenMode, setLastChapter, setZenMode, toggleChapterComplete } from '../state/progress';
import { renderMermaidDiagrams } from '../components/MermaidRenderer';
import { mountLab } from '../components/InteractiveLabs';

export async function loadChapterData(slug: string): Promise<ChapterDetail | null> {
  const res = await fetch(`./data/chapters/${slug}.json`);
  if (!res.ok) return null;
  return (await res.json()) as ChapterDetail;
}

export function renderChapterView(
  root: HTMLElement,
  manifest: ManifestData,
  chapter: ChapterDetail | null,
  queryParams: URLSearchParams
): () => void {
  if (!chapter) {
    root.innerHTML = `<main class="container"><h1 id="page-heading" tabindex="-1">Chapter not found</h1><p><a href="#/">Back to Home</a></p></main>`;
    return () => {};
  }
  setLastChapter(chapter.slug);

  const completed = getCompletedSet();
  let isDone = completed.has(chapter.slug);
  let isZen = getZenMode();
  const prevChapter = chapter.prevSlug ? manifest.chapters.find((c) => c.slug === chapter.prevSlug) : null;
  const nextChapter = chapter.nextSlug ? manifest.chapters.find((c) => c.slug === chapter.nextSlug) : null;
  const currentMod = manifest.modules.find((m) => m.id === chapter.moduleId);
  const currentModChapters = manifest.chapters.filter((c) => c.moduleId === chapter.moduleId);
  const modAccent = currentMod?.accent || 'var(--accent)';

  const getModProgress = () => {
    const doneSet = getCompletedSet();
    const doneCount = currentModChapters.filter((c) => doneSet.has(c.slug)).length;
    const total = currentModChapters.length;
    const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
    const remaining = total - doneCount;
    return { doneCount, total, pct, remaining, totalDone: doneSet.size };
  };

  const initProg = getModProgress();

  root.innerHTML = `
    <div class="reader-shell ${isZen ? 'is-zen' : ''}" id="reader-shell">
      <aside class="reader-sidebar" id="reader-sidebar" aria-label="Curriculum navigation">
        <div class="sidebar-section-label" id="sidebar-curriculum-label">Curriculum (${initProg.totalDone}/${manifest.stats.totalChapters})</div>
        ${manifest.modules
          .map((mod) => {
            const modChs = manifest.chapters.filter((c) => c.moduleId === mod.id);
            const modDone = modChs.filter((c) => completed.has(c.slug)).length;
            const isOpen = mod.id === chapter.moduleId;
            const allDone = modDone === modChs.length && modChs.length > 0;
            return `
            <details class="sidebar-module" data-sidebar-mod="${mod.id}" ${isOpen ? 'open' : ''}>
              <summary>
                <span class="sidebar-mod-title">${mod.number}. ${mod.title}</span>
                <span class="sidebar-mod-count ${allDone ? 'is-done' : ''}" data-mod-count="${mod.id}">${allDone ? `✓ ${modDone}/${modChs.length}` : `${modDone}/${modChs.length}`}</span>
              </summary>
              <ul class="sidebar-chapter-list">
                ${modChs
                  .map(
                    (c) => `
                  <li>
                    <a class="sidebar-chapter-link ${c.slug === chapter.slug ? 'is-current' : ''}" data-sidebar-slug="${c.slug}" href="#/chapter/${c.slug}">
                      <span>${c.num}. ${c.title}</span>
                      <span class="sidebar-done-dot" title="Completed" style="${completed.has(c.slug) ? '' : 'display:none;'}"></span>
                    </a>
                  </li>`
                  )
                  .join('')}
              </ul>
            </details>`;
          })
          .join('')}
      </aside>

      <article class="reader-article">
        <header class="chapter-header">
          <div class="chapter-breadcrumbs">
            <a href="#/">Home</a>
            <span>/</span>
            <span>Module ${chapter.moduleNumber}: ${chapter.moduleTitle}</span>
            <span>/</span>
            <span>Chapter ${chapter.num}</span>
          </div>
          <h1 id="page-heading" tabindex="-1" class="chapter-title">${chapter.num}. ${chapter.title}</h1>
          <div class="chapter-meta-bar">
            <div class="chapter-meta-pills">
              <span class="meta-pill">Prerequisites: ${chapter.prerequisites}</span>
              <span class="meta-pill">${chapter.readingTime}</span>
              <span class="meta-pill">${chapter.wordCount.toLocaleString()} words</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${
                chapter.labIds.length > 0
                  ? `<button type="button" class="btn-ghost btn-sm" id="jump-lab-btn">Interactive Lab ↓</button>`
                  : ''
              }
              <button type="button" class="btn-ghost btn-sm mobile-only" id="drawer-toggle-btn">Chapters</button>
              <button type="button" class="btn-ghost btn-sm" id="zen-toggle-btn">${isZen ? 'Exit Focus' : 'Focus Mode'}</button>
            </div>
          </div>
          <div class="chapter-module-progress" aria-label="Module progress">
            <div class="chapter-module-progress-top">
              <span class="chapter-mod-name">
                <span class="momentum-dot" style="background:${modAccent}"></span>
                Module ${chapter.moduleNumber} Progress
              </span>
              <span class="chapter-mod-stat" id="header-mod-progress-text"></span>
            </div>
            <div class="mini-progress-track is-thin" role="progressbar" id="header-mod-progress-bar" aria-valuenow="${initProg.pct}" aria-valuemin="0" aria-valuemax="100">
              <div class="mini-progress-fill" id="header-mod-progress-fill" style="width:${initProg.pct}%;background:${modAccent};"></div>
            </div>
          </div>
        </header>

        <div class="prose" id="chapter-prose">${chapter.html}</div>

        <footer class="chapter-footer">
          <div class="complete-bar ${isDone ? 'is-completed' : ''}" id="complete-bar">
            <div class="complete-bar-info">
              <div class="complete-bar-title-row">
                <span class="complete-check-badge ${isDone ? 'is-checked' : ''}" id="complete-check-badge" aria-hidden="true">${isDone ? '✓' : '○'}</span>
                <strong id="complete-status-text"></strong>
              </div>
              <div class="complete-subtext" id="complete-subtext"></div>
              <div class="mini-progress-track is-thin complete-mod-track" aria-hidden="true">
                <div class="mini-progress-fill" id="footer-mod-progress-fill" style="width:${initProg.pct}%;background:${modAccent};"></div>
              </div>
            </div>
            <div class="complete-actions" id="complete-actions"></div>
          </div>
          <div class="prev-next-grid">
            ${
              prevChapter
                ? `<a class="prev-next-card" href="#/chapter/${prevChapter.slug}">
                    <span class="prev-next-dir">← Previous</span>
                    <span class="prev-next-title">${prevChapter.num}. ${prevChapter.title}</span>
                  </a>`
                : `<a class="prev-next-card" href="#/">
                    <span class="prev-next-dir">← Start</span>
                    <span class="prev-next-title">Home & Architecture Blueprint</span>
                  </a>`
            }
            ${
              nextChapter
                ? `<a class="prev-next-card is-next-card ${isDone ? 'is-emphasized' : ''}" id="next-chapter-card" style="text-align:right;" href="#/chapter/${nextChapter.slug}">
                    <span class="prev-next-dir" id="next-chapter-dir">${isDone ? 'Up Next →' : 'Next →'}</span>
                    <span class="prev-next-title">${nextChapter.num}. ${nextChapter.title}</span>
                  </a>`
                : `<a class="prev-next-card is-next-card ${isDone ? 'is-emphasized' : ''}" id="next-chapter-card" style="text-align:right;" href="#/glossary">
                    <span class="prev-next-dir" id="next-chapter-dir">Reference →</span>
                    <span class="prev-next-title">Plain-English Glossary</span>
                  </a>`
            }
          </div>
        </footer>
      </article>

      <aside class="reader-toc" aria-label="On this page">
        <div class="sidebar-section-label">On This Page</div>
        <ul class="toc-list" id="toc-list">
          ${chapter.headings
            .map(
              (h) => `
            <li>
              <a class="toc-link ${h.level === 3 ? 'is-sub' : ''}" data-toc-id="${h.id}" href="#${h.id}">
                ${h.text.replace(/</g, '&lt;')}
              </a>
            </li>`
            )
            .join('')}
        </ul>
      </aside>
    </div>

    <nav class="mobile-reader-bar" aria-label="Mobile chapter navigation">
      ${
        prevChapter
          ? `<a class="mobile-bar-btn" href="#/chapter/${prevChapter.slug}">← Prev</a>`
          : `<a class="mobile-bar-btn" href="#/">← Home</a>`
      }
      <button type="button" class="mobile-bar-btn is-center" id="mobile-chapters-btn" aria-expanded="false">
        Chapters · ${chapter.num}
      </button>
      ${
        nextChapter
          ? `<a class="mobile-bar-btn is-accent" href="#/chapter/${nextChapter.slug}">Next →</a>`
          : `<a class="mobile-bar-btn is-accent" href="#/glossary">Glossary →</a>`
      }
    </nav>
  `;

  const cleanups: (() => void)[] = [];
  const proseEl = root.querySelector<HTMLElement>('#chapter-prose')!;

  // Mount interactive browser simulators right before Section 7 ("Key Takeaways & Quick Self-Check")
  // so first-time readers get the intuition, deep dive, and pitfalls before experimenting.
  if (chapter.labIds.length > 0) {
    const labsMount = document.createElement('div');
    labsMount.id = 'chapter-labs-mount';
    labsMount.className = 'inline-lab-mount';

    const takeawaysHeading = Array.from(proseEl.querySelectorAll<HTMLElement>('h2')).find((h) =>
      h.id.startsWith('7-key-takeaways')
    );
    if (takeawaysHeading) {
      const anchorTarget =
        takeawaysHeading.previousElementSibling?.tagName === 'HR'
          ? takeawaysHeading.previousElementSibling
          : takeawaysHeading;
      anchorTarget.insertAdjacentElement('beforebegin', labsMount);
      labsMount.insertAdjacentElement('beforebegin', document.createElement('hr'));
    } else {
      proseEl.appendChild(labsMount);
    }

    for (const labId of chapter.labIds) {
      const labDef = manifest.labs.find((l) => l.id === labId);
      if (!labDef) continue;
      const slot = document.createElement('div');
      labsMount.appendChild(slot);
      cleanups.push(mountLab(slot, labDef));
    }

    const jumpLabBtn = root.querySelector<HTMLButtonElement>('#jump-lab-btn');
    jumpLabBtn?.addEventListener('click', () => {
      labsMount.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  // Commitment-bias Self-Check live progress counter
  const quizDetails = Array.from(proseEl.querySelectorAll<HTMLDetailsElement>('details.quiz-reveal'));
  if (quizDetails.length > 0) {
    const reviewed = new Set<HTMLDetailsElement>();
    const pill = document.createElement('span');
    pill.className = 'self-check-pill';
    pill.textContent = `0/${quizDetails.length} reviewed`;

    const selfCheckHeading = Array.from(proseEl.querySelectorAll<HTMLElement>('h3')).find((h) =>
      h.textContent?.toLowerCase().includes('self-check')
    );
    if (selfCheckHeading) {
      selfCheckHeading.classList.add('self-check-heading');
      selfCheckHeading.appendChild(pill);
    } else {
      quizDetails[0].insertAdjacentElement('beforebegin', pill);
    }

    const updateQuizCount = () => {
      const count = reviewed.size;
      const allReviewed = count === quizDetails.length;
      pill.textContent = allReviewed ? `✓ ${count}/${quizDetails.length} reviewed` : `${count}/${quizDetails.length} reviewed`;
      pill.classList.toggle('is-complete', allReviewed);
    };

    quizDetails.forEach((det) => {
      det.addEventListener('toggle', () => {
        if (det.open) {
          reviewed.add(det);
          updateQuizCount();
        }
      });
    });
  }

  // Render Mermaid diagrams + re-render when theme toggles
  void renderMermaidDiagrams(proseEl);
  const onThemeChange = () => {
    void renderMermaidDiagrams(proseEl);
  };
  window.addEventListener('theme-change', onThemeChange);
  cleanups.push(() => window.removeEventListener('theme-change', onThemeChange));

  // Copy code buttons
  proseEl.querySelectorAll<HTMLButtonElement>('.copy-code-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pre = btn.closest('.code-block')?.querySelector('pre');
      if (!pre) return;
      try {
        await navigator.clipboard.writeText(pre.textContent || '');
        btn.textContent = 'Copied!';
        setTimeout(() => {
          btn.textContent = 'Copy';
        }, 1500);
      } catch {}
    });
  });

  // Smooth in-chapter anchor links (since router uses hash `#/...`)
  root.querySelectorAll<HTMLAnchorElement>('.toc-link, .heading-anchor').forEach((link) => {
    link.addEventListener('click', (e) => {
      const targetId = link.dataset.tocId || link.dataset.anchor;
      if (!targetId) return;
      const targetEl = document.getElementById(targetId);
      if (targetEl) {
        e.preventDefault();
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        targetEl.focus({ preventScroll: true });
      }
    });
  });

  // Scroll-spy for Right TOC
  const tocLinks = Array.from(root.querySelectorAll<HTMLElement>('.toc-link'));
  const headingEls = chapter.headings
    .map((h) => document.getElementById(h.id))
    .filter((el): el is HTMLElement => Boolean(el));

  if (headingEls.length > 0 && tocLinks.length > 0) {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            tocLinks.forEach((l) => l.classList.toggle('is-active', l.dataset.tocId === entry.target.id));
          }
        }
      },
      { rootMargin: '-90px 0px -70% 0px', threshold: 0 }
    );
    headingEls.forEach((el) => observer.observe(el));
    cleanups.push(() => observer.disconnect());
  }

  // Zen focus mode & mobile drawer
  const shell = root.querySelector<HTMLElement>('#reader-shell')!;
  const zenBtn = root.querySelector<HTMLButtonElement>('#zen-toggle-btn')!;
  zenBtn.addEventListener('click', () => {
    isZen = !isZen;
    setZenMode(isZen);
    shell.classList.toggle('is-zen', isZen);
    zenBtn.textContent = isZen ? 'Exit Focus' : 'Focus Mode';
  });

  const sidebar = root.querySelector<HTMLElement>('#reader-sidebar')!;
  const drawerBtn = root.querySelector<HTMLButtonElement>('#drawer-toggle-btn');
  const mobileChaptersBtn = root.querySelector<HTMLButtonElement>('#mobile-chapters-btn');

  const toggleDrawer = () => {
    const open = sidebar.classList.toggle('is-drawer-open');
    mobileChaptersBtn?.setAttribute('aria-expanded', String(open));
    if (mobileChaptersBtn) {
      mobileChaptersBtn.textContent = open ? '✕ Close' : `Chapters · ${chapter.num}`;
    }
  };

  drawerBtn?.addEventListener('click', toggleDrawer);
  mobileChaptersBtn?.addEventListener('click', toggleDrawer);
  sidebar.querySelectorAll<HTMLAnchorElement>('.sidebar-chapter-link').forEach((link) => {
    link.addEventListener('click', () => {
      sidebar.classList.remove('is-drawer-open');
      mobileChaptersBtn?.setAttribute('aria-expanded', 'false');
    });
  });

  // Goal-Gradient + Peak-End completion bar state sync
  const completeBar = root.querySelector<HTMLElement>('#complete-bar')!;
  const checkBadge = root.querySelector<HTMLElement>('#complete-check-badge')!;
  const statusText = root.querySelector<HTMLElement>('#complete-status-text')!;
  const subtext = root.querySelector<HTMLElement>('#complete-subtext')!;
  const actionsEl = root.querySelector<HTMLElement>('#complete-actions')!;
  const headerModText = root.querySelector<HTMLElement>('#header-mod-progress-text')!;
  const headerModBar = root.querySelector<HTMLElement>('#header-mod-progress-bar')!;
  const headerModFill = root.querySelector<HTMLElement>('#header-mod-progress-fill')!;
  const footerModFill = root.querySelector<HTMLElement>('#footer-mod-progress-fill')!;
  const sidebarCurriculumLabel = root.querySelector<HTMLElement>('#sidebar-curriculum-label')!;
  const nextCard = root.querySelector<HTMLElement>('#next-chapter-card');
  const nextCardDir = root.querySelector<HTMLElement>('#next-chapter-dir');

  const syncCompletionUI = (celebrate = false) => {
    const prog = getModProgress();
    const modDone = prog.remaining === 0 && prog.total > 0;

    // Header module progress bar
    headerModText.textContent = modDone
      ? `✓ Complete (${prog.doneCount}/${prog.total})`
      : `${prog.doneCount}/${prog.total} complete · ${prog.remaining} left`;
    headerModText.classList.toggle('is-complete', modDone);
    headerModBar.setAttribute('aria-valuenow', String(prog.pct));
    headerModFill.style.width = `${prog.pct}%`;
    footerModFill.style.width = `${prog.pct}%`;

    // Sidebar live progress updates
    sidebarCurriculumLabel.textContent = `Curriculum (${prog.totalDone}/${manifest.stats.totalChapters})`;
    const modCountBadge = root.querySelector<HTMLElement>(`[data-mod-count="${chapter.moduleId}"]`);
    if (modCountBadge) {
      modCountBadge.textContent = modDone ? `✓ ${prog.doneCount}/${prog.total}` : `${prog.doneCount}/${prog.total}`;
      modCountBadge.classList.toggle('is-done', modDone);
    }
    const activeDot = root.querySelector<HTMLElement>(`[data-sidebar-slug="${chapter.slug}"] .sidebar-done-dot`);
    if (activeDot) {
      activeDot.style.display = isDone ? '' : 'none';
    }

    // Peak-End complete bar
    completeBar.classList.toggle('is-completed', isDone);
    completeBar.classList.toggle('is-module-milestone', isDone && modDone);
    checkBadge.classList.toggle('is-checked', isDone);
    checkBadge.textContent = isDone ? '✓' : '○';

    if (celebrate && isDone) {
      checkBadge.classList.remove('is-popping');
      void checkBadge.offsetWidth;
      checkBadge.classList.add('is-popping');
    }

    if (isDone) {
      statusText.textContent = modDone
        ? `Module ${chapter.moduleNumber} complete!`
        : 'Chapter marked complete!';
      subtext.textContent = modDone
        ? `All ${prog.total} chapters in ${chapter.moduleTitle} finished.`
        : `Module ${chapter.moduleNumber}: ${prog.doneCount} of ${prog.total} done · ${
            prog.remaining === 1 ? 'just 1 chapter left in this module.' : `${prog.remaining} chapters left in this module.`
          }`;

      actionsEl.innerHTML = `
        ${
          nextChapter
            ? `<a class="btn-primary" href="#/chapter/${nextChapter.slug}">Continue to Ch. ${nextChapter.num} →</a>`
            : `<a class="btn-primary" href="#/roadmap">View Full Roadmap →</a>`
        }
        <button type="button" class="btn-ghost btn-sm" id="complete-btn">Undo</button>
      `;
    } else {
      statusText.textContent = 'Finished reading this chapter?';
      subtext.textContent =
        prog.remaining === 1
          ? `Mark complete to finish Module ${chapter.moduleNumber} (${prog.total}/${prog.total})!`
          : `Module ${chapter.moduleNumber}: ${prog.doneCount} of ${prog.total} complete · progress saves locally.`;

      actionsEl.innerHTML = `
        <button type="button" class="btn-primary" id="complete-btn">✓ Mark Complete</button>
        ${
          nextChapter
            ? `<button type="button" class="btn-secondary" id="complete-next-btn">Complete & Next →</button>`
            : ''
        }
      `;
    }

    if (nextCard) {
      nextCard.classList.toggle('is-emphasized', isDone);
    }
    if (nextCardDir && nextChapter) {
      nextCardDir.textContent = isDone ? 'Up Next →' : 'Next →';
    }

    root.querySelector<HTMLButtonElement>('#complete-btn')?.addEventListener('click', () => {
      isDone = toggleChapterComplete(chapter.slug);
      syncCompletionUI(isDone);
    });

    root.querySelector<HTMLButtonElement>('#complete-next-btn')?.addEventListener('click', () => {
      if (!isDone) {
        isDone = toggleChapterComplete(chapter.slug);
      }
      if (nextChapter) {
        window.location.hash = `#/chapter/${nextChapter.slug}`;
      }
    });
  };

  syncCompletionUI(false);

  // Keyboard shortcuts [ and ] for Prev/Next chapter
  const onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (e.key === '[' && prevChapter) {
      window.location.hash = `#/chapter/${prevChapter.slug}`;
    } else if (e.key === ']' && nextChapter) {
      window.location.hash = `#/chapter/${nextChapter.slug}`;
    } else if (e.key.toLowerCase() === 'z' && !e.metaKey && !e.ctrlKey) {
      zenBtn.click();
    }
  };
  window.addEventListener('keydown', onKey);
  cleanups.push(() => window.removeEventListener('keydown', onKey));

  // Scroll to deep-linked section or lab if requested
  const sectionParam = queryParams.get('section');
  const labParam = queryParams.get('lab');
  if (sectionParam) {
    setTimeout(() => {
      document.getElementById(sectionParam)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  } else if (labParam) {
    setTimeout(() => {
      document.getElementById(`lab-${labParam}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }

  return () => {
    cleanups.forEach((fn) => fn());
  };
}
