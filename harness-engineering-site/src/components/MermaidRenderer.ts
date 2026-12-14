import mermaid from 'mermaid';
import { getActivePalette } from './ThemeToggle';
import { attachDialogFallbacks, closeDialogSmoothly } from '../utils/modernDom';

let lightboxInitialized = false;
let currentZoom = 1;
let panX = 0;
let panY = 0;

function configureMermaid(): void {
  const m = getActivePalette().mermaid;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'loose',
    theme: 'base',
    fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
    flowchart: {
      htmlLabels: true,
      curve: 'basis',
      nodeSpacing: 32,
      rankSpacing: 38,
      padding: 10,
      wrappingWidth: 240,
      useMaxWidth: true,
    },
    sequence: {
      actorMargin: 56,
      boxMargin: 12,
      messageMargin: 36,
      mirrorActors: false,
      useMaxWidth: true,
    },
    themeVariables: {
      fontSize: '14px',
      background: m.background,
      primaryColor: m.primaryColor,
      primaryTextColor: m.primaryTextColor,
      primaryBorderColor: m.primaryBorderColor,
      secondaryColor: m.secondaryColor,
      secondaryTextColor: m.primaryTextColor,
      secondaryBorderColor: m.secondaryBorderColor,
      tertiaryColor: m.tertiaryColor,
      tertiaryTextColor: m.primaryTextColor,
      lineColor: m.lineColor,
      textColor: m.primaryTextColor,
      mainBkg: m.primaryColor,
      nodeBorder: m.primaryBorderColor,
      edgeLabelBackground: m.edgeLabelBackground,
      clusterBkg: m.clusterBkg,
      clusterBorder: m.clusterBorder,
      actorBkg: m.primaryColor,
      actorBorder: m.secondaryBorderColor,
      actorTextColor: m.primaryTextColor,
      signalColor: m.primaryTextColor,
      labelBoxBkgColor: m.tertiaryColor,
      labelTextColor: m.primaryTextColor,
      noteBkgColor: m.noteBkgColor,
      noteTextColor: m.primaryTextColor,
      noteBorderColor: m.primaryBorderColor,
    },
  });
}

function initDiagramLightbox(): void {
  if (lightboxInitialized) return;
  lightboxInitialized = true;

  const dialog = document.getElementById('diagram-dialog') as HTMLDialogElement | null;
  const viewport = document.getElementById('diagram-viewport');
  const canvas = document.getElementById('diagram-canvas');
  const zoomLabel = document.getElementById('diagram-zoom-label');
  const zoomInBtn = document.getElementById('diagram-zoom-in');
  const zoomOutBtn = document.getElementById('diagram-zoom-out');
  const resetBtn = document.getElementById('diagram-zoom-reset');
  const closeBtn = document.getElementById('diagram-close-btn');

  if (!dialog || !viewport || !canvas || !zoomLabel) return;
  attachDialogFallbacks(dialog);

  const applyTransform = () => {
    canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${currentZoom})`;
    zoomLabel.textContent = `${Math.round(currentZoom * 100)}%`;
  };

  zoomInBtn?.addEventListener('click', () => {
    currentZoom = Math.min(3.5, currentZoom + 0.25);
    applyTransform();
  });

  zoomOutBtn?.addEventListener('click', () => {
    currentZoom = Math.max(0.4, currentZoom - 0.25);
    applyTransform();
  });

  resetBtn?.addEventListener('click', () => {
    currentZoom = 1;
    panX = 0;
    panY = 0;
    applyTransform();
  });

  closeBtn?.addEventListener('click', () => {
    void closeDialogSmoothly(dialog);
  });

  viewport.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      currentZoom = Math.min(3.5, Math.max(0.4, currentZoom + delta));
      applyTransform();
    },
    { passive: false }
  );

  let dragging = false;
  let startX = 0;
  let startY = 0;
  viewport.addEventListener('pointerdown', (e) => {
    dragging = true;
    startX = e.clientX - panX;
    startY = e.clientY - panY;
    viewport.setPointerCapture(e.pointerId);
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    panX = e.clientX - startX;
    panY = e.clientY - startY;
    applyTransform();
  });
  viewport.addEventListener('pointerup', () => {
    dragging = false;
  });
  viewport.addEventListener('pointercancel', () => {
    dragging = false;
  });
}

export function openDiagramLightbox(svgMarkup: string, title = 'Architecture Diagram'): void {
  initDiagramLightbox();
  const dialog = document.getElementById('diagram-dialog') as HTMLDialogElement | null;
  const canvas = document.getElementById('diagram-canvas');
  const titleEl = document.getElementById('diagram-dialog-title');
  const zoomLabel = document.getElementById('diagram-zoom-label');
  if (!dialog || !canvas) return;

  currentZoom = 1;
  panX = 0;
  panY = 0;
  canvas.innerHTML = svgMarkup;
  const svg = canvas.querySelector<SVGSVGElement>('svg');
  if (svg) {
    const vb = svg.viewBox?.baseVal;
    const natW = Number(svg.dataset.naturalW) || (vb && vb.width > 0 ? Math.ceil(vb.width) : 820);
    const natH = Number(svg.dataset.naturalH) || (vb && vb.height > 0 ? Math.ceil(vb.height) : 520);
    const fitW = Math.min(window.innerWidth * 0.86, 1100);
    const fitH = Math.max(360, window.innerHeight * 0.76);
    const scale = Math.min(1.2, fitW / natW, fitH / natH);
    svg.style.maxWidth = 'none';
    svg.style.width = `${Math.max(240, Math.round(natW * scale))}px`;
    svg.style.height = 'auto';
  }
  canvas.style.transform = `translate(0px, 0px) scale(${currentZoom})`;
  if (zoomLabel) zoomLabel.textContent = `${Math.round(currentZoom * 100)}%`;
  if (titleEl) titleEl.textContent = title;
  dialog.showModal();
}

let renderSeq = 0;

function decodeBase64Utf8(b64: string): string {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function renderMermaidDiagrams(container: HTMLElement): Promise<void> {
  initDiagramLightbox();
  const figures = Array.from(container.querySelectorAll<HTMLElement>('.mermaid-figure'));
  if (figures.length === 0) return;

  configureMermaid();

  for (const fig of figures) {
    const b64 = fig.dataset.mermaidB64;
    const stageEl = fig.querySelector<HTMLElement>('.mermaid-stage');
    if (!b64 || !stageEl) continue;

    const rawCode = decodeBase64Utf8(b64).trim();
    if (!rawCode) continue;

    renderSeq += 1;
    const svgId = `mermaid-svg-${Date.now()}-${renderSeq}`;
    const scratch = document.createElement('div');
    scratch.style.cssText = 'position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none;';
    document.body.appendChild(scratch);
    try {
      const { svg } = await mermaid.render(svgId, rawCode, scratch);
      stageEl.innerHTML = svg;
      const svgEl = stageEl.querySelector<SVGSVGElement>('svg');
      if (svgEl) {
        const vb = svgEl.viewBox?.baseVal;
        const naturalW = vb && vb.width > 0 ? Math.ceil(vb.width) : 0;
        const naturalH = vb && vb.height > 0 ? Math.ceil(vb.height) : 0;
        if (naturalW > 0) {
          svgEl.dataset.naturalW = String(naturalW);
          svgEl.dataset.naturalH = String(naturalH);
          const maxInlineH = 620;
          let cappedW = naturalW;
          if (naturalH > maxInlineH) {
            cappedW = Math.max(260, Math.round(naturalW * (maxInlineH / naturalH)));
          }
          svgEl.style.width = '100%';
          svgEl.style.maxWidth = `min(100%, ${cappedW}px)`;
          svgEl.style.height = 'auto';
        }
      }
    } catch {
      stageEl.innerHTML = `<pre class="lab-pre">${rawCode.replace(/</g, '&lt;')}</pre>`;
    } finally {
      scratch.remove();
      document.getElementById(`d${svgId}`)?.remove();
    }

    const zoomBtn = fig.querySelector<HTMLButtonElement>('[data-action="zoom"]');
    const copyBtn = fig.querySelector<HTMLButtonElement>('[data-action="copy"]');
    const diagramTitle = fig.dataset.diagramTitle || 'Architecture Diagram';

    if (zoomBtn && !zoomBtn.dataset.bound) {
      zoomBtn.dataset.bound = '1';
      zoomBtn.addEventListener('click', () => {
        openDiagramLightbox(stageEl.innerHTML, diagramTitle);
      });
    }

    if (copyBtn && !copyBtn.dataset.bound) {
      copyBtn.dataset.bound = '1';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(rawCode);
          copyBtn.textContent = 'Copied!';
          setTimeout(() => {
            copyBtn.textContent = 'Copy source';
          }, 1500);
        } catch {}
      });
    }
  }
}
