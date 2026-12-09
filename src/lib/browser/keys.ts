export interface KeySpec {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

export const KEYS: Record<string, KeySpec> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
};

const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

export function parseKeyCombo(combo: string): { spec: KeySpec; modifiers: number } {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  let modifiers = 0;
  let main = parts.pop() ?? '';
  for (const p of parts) {
    const m = MODIFIERS[p.toLowerCase()];
    if (m) modifiers |= m;
  }
  const named = KEYS[main.toLowerCase()];
  if (named) return { spec: named, modifiers };
  if (main.length === 1) {
    const upper = main.toUpperCase();
    const isLetter = /[A-Z]/.test(upper);
    const isDigit = /[0-9]/.test(main);
    return {
      spec: {
        key: main,
        code: isLetter ? `Key${upper}` : isDigit ? `Digit${main}` : '',
        keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
        text: modifiers & (1 | 2 | 4) ? undefined : main,
      },
      modifiers,
    };
  }
  throw new Error(`Unknown key "${combo}". Use names like Enter, Tab, Escape, ArrowDown, PageDown, or combos like Control+A.`);
}

/** True when the combo's main key is Enter ("Enter", "Control+Enter", "Shift + Return"): it can submit or activate. */
export function isEnterCombo(combo: string): boolean {
  const main = combo.split('+').map((p) => p.trim()).filter(Boolean).pop() ?? '';
  return /^(?:enter|numpadenter|return)$/i.test(main);
}

/**
 * True when the combo's main key is Space ("Space", " ", "Spacebar", "Shift+Space"): on a focused
 * button it activates it, like a click. In a text field it only types a space.
 */
export function isSpaceCombo(combo: string): boolean {
  if (/(?:^|\+)\s+$/.test(combo)) return true;
  const main = combo.split('+').map((p) => p.trim()).filter(Boolean).pop() ?? '';
  return /^(?:space|spacebar)$/i.test(main);
}
