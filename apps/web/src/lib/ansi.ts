export interface AnsiSegment {
  className: string;
  text: string;
}

const FG_COLORS: Record<number, string> = {
  30: 'text-zinc-500',
  31: 'text-red-400',
  32: 'text-emerald-400',
  33: 'text-amber-300',
  34: 'text-blue-400',
  35: 'text-fuchsia-400',
  36: 'text-cyan-400',
  37: 'text-zinc-200',
  90: 'text-zinc-400',
  91: 'text-red-300',
  92: 'text-emerald-300',
  93: 'text-yellow-200',
  94: 'text-sky-300',
  95: 'text-pink-300',
  96: 'text-cyan-300',
  97: 'text-white',
};

interface AnsiStyleState {
  bold: boolean;
  dim: boolean;
  fg: string;
  italic: boolean;
  underline: boolean;
}

const emptyState = (): AnsiStyleState => ({
  bold: false,
  dim: false,
  fg: '',
  italic: false,
  underline: false,
});

const styleClassName = (state: AnsiStyleState): string => {
  const parts: string[] = [];
  if (state.fg) {
    parts.push(state.fg);
  }
  if (state.bold) {
    parts.push('font-semibold');
  }
  if (state.dim) {
    parts.push('opacity-70');
  }
  if (state.italic) {
    parts.push('italic');
  }
  if (state.underline) {
    parts.push('underline');
  }
  return parts.join(' ');
};

const applySgrCodes = (state: AnsiStyleState, params: string): void => {
  const rawCodes = params === '' ? [0] : params.split(';').map(Number);
  for (const code of rawCodes) {
    if (Number.isNaN(code) || code === 0) {
      state.bold = false;
      state.dim = false;
      state.fg = '';
      state.italic = false;
      state.underline = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 39) {
      state.fg = '';
    } else if (FG_COLORS[code]) {
      state.fg = FG_COLORS[code];
    }
  }
};

// Matches CSI escape sequences (`ESC [ ... final-byte`). SGR ends with `m`.
// oxlint-disable-next-line no-control-regex
const ANSI_CSI_REGEX = /\u001B\[([0-9;?]*)([A-Za-z])/g;

/**
 * Safely parses ANSI SGR color/style codes into styled text spans and strips
 * non-SGR terminal control sequences (cursor movement, clear-line, etc.).
 */
export const parseAnsi = (input: string): AnsiSegment[] => {
  if (!input.includes('\u001B')) {
    return [{ className: '', text: input }];
  }

  const state = emptyState();
  const segments: AnsiSegment[] = [];
  let lastIndex = 0;

  for (const match of input.matchAll(ANSI_CSI_REGEX)) {
    const matchIndex = match.index;
    if (matchIndex > lastIndex) {
      segments.push({
        className: styleClassName(state),
        text: input.slice(lastIndex, matchIndex),
      });
    }
    const [, params = '', command = ''] = match;
    if (command === 'm') {
      applySgrCodes(state, params);
    }
    lastIndex = matchIndex + match[0].length;
  }

  if (lastIndex < input.length) {
    segments.push({
      className: styleClassName(state),
      text: input.slice(lastIndex),
    });
  }

  return segments.length > 0 ? segments : [{ className: '', text: '' }];
};
