/** Viewer-wide keyboard shortcuts. Native control keys are handled separately. */
export const SHORTCUTS = {
  prevPage: ['Previous page', 'P', 'Shift+P', 'ArrowLeft', 'Ctrl+ArrowLeft'],
  nextPage: ['Next page', 'N', 'Shift+N', 'ArrowRight', 'Ctrl+ArrowRight'],
  prevScreen: ['Scroll up one screen or go to the previous page', 'PageUp'],
  nextScreen: ['Scroll down one screen or go to the next page', 'PageDown'],
  firstPage: ['First page', 'Home', 'Ctrl+Home'],
  lastPage: ['Last page', 'End', 'Ctrl+End'],
  back: ['Previous view', 'B'],
  forward: ['Next view', 'F'],
  mode: ['Cycle mode', 'M', 'Shift+M'],
  reload: ['Reload PDF', 'R'],
  help: ['Open Help', 'H'],
  zoomIn: ['Zoom in', 'Plus', 'Shift+Plus', 'Equal', 'Shift+Equal'],
  zoomOut: ['Zoom out', 'Minus', 'Shift+Minus'],
  scrollUp: ['Scroll up', 'Ctrl+ArrowUp'],
  scrollDown: ['Scroll down', 'Ctrl+ArrowDown'],
  crosshairLeft: ['Move crosshair left', 'Alt+ArrowLeft'],
  crosshairRight: ['Move crosshair right', 'Alt+ArrowRight'],
  crosshairUp: ['Move crosshair up', 'Alt+ArrowUp'],
  crosshairDown: ['Move crosshair down', 'Alt+ArrowDown'],
};

export const CROSSHAIR_STEPS = {
  crosshairLeft: [-1, 0],
  crosshairRight: [1, 0],
  crosshairUp: [0, -1],
  crosshairDown: [0, 1],
};

export function resolveKeybindings(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw Error('Invalid server keybindings');
  }
  const actions = new Map(), bindings = new Map();
  const catalog = Object.entries(SHORTCUTS);
  // Claim explicit chords first, then fill unclaimed defaults.
  for (const [action, chords] of Object.entries(overrides)) {
    if (!Object.hasOwn(SHORTCUTS, action) || !Array.isArray(chords)) throw Error('Invalid server keybindings');
    for (const chord of chords) {
      if (typeof chord !== 'string' || actions.has(chord.toLowerCase())) throw Error('Invalid server keybindings');
      actions.set(chord.toLowerCase(), action);
    }
  }
  for (const [action, [, ...defaults]] of catalog) {
    const keys = Object.hasOwn(overrides, action) ? overrides[action] : defaults;
    for (const chord of keys) {
      const normalized = chord.toLowerCase();
      if (!actions.has(normalized)) actions.set(normalized, action);
    }
    bindings.set(action, keys.filter(chord => actions.get(chord.toLowerCase()) === action));
  }
  return { actions, bindings };
}

const keyNames = { '+': 'plus', '=': 'equal', '-': 'minus' };

export function eventChord(event) {
  const key = event.key?.toLowerCase();
  if (!key || event.getModifierState?.('AltGraph')) return '';
  return [event.ctrlKey && 'ctrl', event.altKey && 'alt', event.shiftKey && 'shift',
    event.metaKey && 'meta', Object.hasOwn(keyNames, key) ? keyNames[key] : key].filter(Boolean).join('+');
}

export function displayChord(chord) {
  return chord.replace(/Arrow(Left|Right|Up|Down)|Page(Up|Down)|Plus|Equal|Minus/g, (name, arrow, page) =>
    arrow ?? (page ? 'Page ' + page : { Plus: '+', Equal: '=', Minus: '−' }[name]));
}
