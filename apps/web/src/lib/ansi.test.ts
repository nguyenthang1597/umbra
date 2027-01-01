import { describe, expect, test } from 'bun:test';

import { parseAnsi } from './ansi';

describe('parseAnsi', () => {
  test('returns plain text untouched when no escape codes exist', () => {
    expect(parseAnsi('All 5 tests passed!')).toEqual([
      { className: '', text: 'All 5 tests passed!' },
    ]);
  });

  test('parses foreground colors, bold, and resets into safe class names', () => {
    const input = '\u001B[1;32mPASS\u001B[0m \u001B[31mFAIL\u001B[39m done';
    expect(parseAnsi(input)).toEqual([
      { className: 'text-emerald-400 font-semibold', text: 'PASS' },
      { className: '', text: ' ' },
      { className: 'text-red-400', text: 'FAIL' },
      { className: '', text: ' done' },
    ]);
  });

  test('strips non-SGR CSI sequences without leaving artifacts', () => {
    const input = '\u001B[2K\u001B[1G\u001B[36mBuilding...\u001B[0m';
    expect(parseAnsi(input)).toEqual([
      { className: 'text-cyan-400', text: 'Building...' },
    ]);
  });
});
