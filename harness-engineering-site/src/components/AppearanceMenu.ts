import {
  FONTS,
  PALETTES,
  getAppearanceState,
  resetAppearance,
  updateAppearance,
  type FontId,
  type PaletteId,
  type ReadingWidthId,
  type TextSizeId,
} from './ThemeToggle';

export function initAppearanceMenu(triggerBtn: HTMLButtonElement): void {
  // Remove any stale popover if re-initialized
  document.getElementById('appearance-popover')?.remove();

  const panel = document.createElement('div');
  panel.id = 'appearance-popover';
  panel.className = 'appearance-popover';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Appearance settings');
  panel.hidden = true;

  const renderPanel = () => {
    const state = getAppearanceState();

    panel.innerHTML = `
      <div class="ap-section">
        <div class="ap-section-head">
          <span class="ap-label">Color Palette</span>
          <button type="button" class="ap-reset-btn" id="ap-reset-btn">Reset</button>
        </div>
        <div class="ap-palette-grid">
          ${PALETTES.map(
            (p) => `
            <button
              type="button"
              class="ap-palette-card ${state.palette === p.id ? 'is-selected' : ''}"
              data-palette-id="${p.id}"
              aria-pressed="${state.palette === p.id}"
            >
              <span class="ap-swatches" aria-hidden="true">
                <span class="ap-swatch" style="background:${p.swatches[0]};border:1px solid rgba(128,128,128,0.28);"></span>
                <span class="ap-swatch" style="background:${p.swatches[1]};"></span>
                <span class="ap-swatch" style="background:${p.swatches[2]};"></span>
              </span>
              <span class="ap-palette-name">${p.name}</span>
              <span class="ap-palette-sub">${p.subtitle}</span>
            </button>`
          ).join('')}
        </div>
      </div>

      <div class="ap-section">
        <div class="ap-section-head">
          <span class="ap-label">Font</span>
        </div>
        <div class="ap-font-grid">
          ${FONTS.map(
            (f) => `
            <button
              type="button"
              class="ap-font-card ${state.font === f.id ? 'is-selected' : ''}"
              data-font-id="${f.id}"
              aria-pressed="${state.font === f.id}"
              style="font-family:${f.stack};"
            >
              <span class="ap-font-sample">Aa</span>
              <span class="ap-font-name">${f.name}</span>
            </button>`
          ).join('')}
        </div>
      </div>

      <div class="ap-footer-row">
        <div class="ap-control-group">
          <span class="ap-label">Reading Width</span>
          <div class="ap-segmented" role="group" aria-label="Reading width">
            <button type="button" class="ap-seg-btn ${state.width === 'cozy' ? 'is-selected' : ''}" data-width-id="cozy" aria-pressed="${state.width === 'cozy'}">Cozy</button>
            <button type="button" class="ap-seg-btn ${state.width === 'wide' ? 'is-selected' : ''}" data-width-id="wide" aria-pressed="${state.width === 'wide'}">Wide</button>
          </div>
        </div>
        <div class="ap-control-group is-right">
          <span class="ap-label">Text Size</span>
          <div class="ap-segmented" role="group" aria-label="Text size">
            <button type="button" class="ap-seg-btn ${state.textSize === 'sm' ? 'is-selected' : ''}" data-size-id="sm" aria-pressed="${state.textSize === 'sm'}">S</button>
            <button type="button" class="ap-seg-btn ${state.textSize === 'md' ? 'is-selected' : ''}" data-size-id="md" aria-pressed="${state.textSize === 'md'}">M</button>
            <button type="button" class="ap-seg-btn ${state.textSize === 'lg' ? 'is-selected' : ''}" data-size-id="lg" aria-pressed="${state.textSize === 'lg'}">L</button>
          </div>
        </div>
      </div>
    `;

    panel.querySelectorAll<HTMLButtonElement>('[data-palette-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateAppearance({ palette: btn.dataset.paletteId as PaletteId });
        renderPanel();
      });
    });

    panel.querySelectorAll<HTMLButtonElement>('[data-font-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateAppearance({ font: btn.dataset.fontId as FontId });
        renderPanel();
      });
    });

    panel.querySelectorAll<HTMLButtonElement>('[data-width-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateAppearance({ width: btn.dataset.widthId as ReadingWidthId });
        renderPanel();
      });
    });

    panel.querySelectorAll<HTMLButtonElement>('[data-size-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        updateAppearance({ textSize: btn.dataset.sizeId as TextSizeId });
        renderPanel();
      });
    });

    panel.querySelector<HTMLButtonElement>('#ap-reset-btn')?.addEventListener('click', () => {
      resetAppearance();
      renderPanel();
    });
  };

  document.body.appendChild(panel);
  renderPanel();

  let isOpen = false;

  const positionPanel = () => {
    const rect = triggerBtn.getBoundingClientRect();
    const margin = 12;
    const panelW = Math.min(496, window.innerWidth - margin * 2);
    panel.style.width = `${panelW}px`;
    const top = Math.min(rect.bottom + 10, window.innerHeight - 120);
    const rightOffset = Math.max(margin, window.innerWidth - rect.right);
    panel.style.top = `${top}px`;
    panel.style.right = `${rightOffset}px`;
  };

  const setOpen = (open: boolean) => {
    isOpen = open;
    panel.hidden = !open;
    triggerBtn.classList.toggle('is-open', open);
    triggerBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      renderPanel();
      positionPanel();
    }
  };

  triggerBtn.setAttribute('aria-haspopup', 'dialog');
  triggerBtn.setAttribute('aria-expanded', 'false');
  triggerBtn.setAttribute('aria-controls', 'appearance-popover');

  panel.addEventListener('click', (e) => {
    e.stopPropagation();
  });

  triggerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    setOpen(!isOpen);
  });

  document.addEventListener('click', (e) => {
    if (!isOpen) return;
    const target = e.target as Node;
    if (!panel.contains(target) && !triggerBtn.contains(target)) {
      setOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (isOpen && e.key === 'Escape') {
      setOpen(false);
      triggerBtn.focus();
    }
  });

  window.addEventListener('resize', () => {
    if (isOpen) positionPanel();
  });

  window.addEventListener('appearance-change', () => {
    if (isOpen) renderPanel();
  });
}
