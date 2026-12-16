import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../../styles.css'), 'utf8');

/** Every rule block `selector { body }` whose selector list contains `sel` exactly (comments stripped). */
function rulesFor(sel: string): string[] {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const sels = m[1]!.split(',').map((x) => x.trim().replace(/\s+/g, ' '));
    if (sels.includes(sel)) out.push(m[2]!);
  }
  return out;
}

describe('styles.css layout regressions', () => {
  it('caps the split-block list height only inside modals, never on the meeting screen list pane', () => {
    // The meeting screen's left pane is <aside class="r2p-split-list">: an unscoped max-height cut it at 55vh.
    for (const body of rulesFor('.r2p-split-list')) expect(body).not.toMatch(/max-height/);
    expect(rulesFor('.modal .r2p-split-list').some((b) => /max-height:\s*55vh/.test(b))).toBe(true);
  });

  it('modal footers do not add the system-bar inset twice (the modal max-height already clears it)', () => {
    const content = rulesFor('.is-mobile .modal:has(.r2p-footer) .modal-content').join('\n');
    expect(content).toMatch(/padding-bottom:\s*0\s*;/);
    const footer = rulesFor('.is-mobile .r2p-footer').join('\n');
    expect(footer).not.toMatch(/--r2p-sab/);
  });
});
