// Some Android devices (e.g. tablets with a taskbar/gesture bar) draw the WebView under the system navigation bar while
// reporting env(safe-area-inset-bottom) = 0. Obsidian still computes its own --safe-area-inset-bottom for that bar, so the
// plugin's bottom bars use the larger of the two - but only when the workspace really reaches the bottom of the window
// (a visible Obsidian navbar already sits above the system bar, so adding the inset again would leave a gap).

/** Bottom gap (px) the plugin's sticky bars need, given Obsidian's inset and how far the workspace reaches. */
export function computeBottomGap(workspaceBottom: number, innerHeight: number, obsidianInset: number): number {
  if (!Number.isFinite(obsidianInset) || obsidianInset <= 0) return 0;
  if (!Number.isFinite(workspaceBottom) || !Number.isFinite(innerHeight)) return 0;
  const covered = workspaceBottom - (innerHeight - obsidianInset);
  return Math.min(obsidianInset, Math.max(0, Math.round(covered)));
}

export const BOTTOM_GAP_VAR = '--r2p-sab';

/** Keeps `--r2p-sab` on <body> up to date. Returns a disposer. */
export function installBottomInset(doc: Document, win: Window): () => void {
  const update = (): void => {
    try {
      const inset = parseFloat(win.getComputedStyle(doc.body).getPropertyValue('--safe-area-inset-bottom'));
      const ws = doc.querySelector('.workspace');
      const bottom = ws ? ws.getBoundingClientRect().bottom : NaN;
      const gap = computeBottomGap(bottom, win.innerHeight, inset);
      doc.body.style.setProperty(BOTTOM_GAP_VAR, `${gap}px`);
    } catch {
      doc.body.style.removeProperty(BOTTOM_GAP_VAR);
    }
  };
  update();
  const t = win.setTimeout(update, 1000);
  win.addEventListener('resize', update);
  win.addEventListener('orientationchange', update);
  win.visualViewport?.addEventListener('resize', update);
  return () => {
    win.clearTimeout(t);
    win.removeEventListener('resize', update);
    win.removeEventListener('orientationchange', update);
    win.visualViewport?.removeEventListener('resize', update);
    doc.body.style.removeProperty(BOTTOM_GAP_VAR);
  };
}
