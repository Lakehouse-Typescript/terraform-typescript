import assert from 'node:assert/strict';
import test from 'node:test';
import { couldContinueConsoleEntry } from '../dist/runtime/console-entry.js';

test('interactive entries continue while delimiters remain open', () => {
  for (const [lines, expected] of [
    [[], false], [['foo('], true], [['foo(', '  1,', ')'], false],
    [['{ a = ['], true], [['{ a = [', '] }'], false],
    [['([)]'], false], [['[', ''], false],
    [['"["'], false], [['1 # ('], false], [['"unterminated'], false],
    [['<<EOF'], true], [['<<EOF', 'text'], true], [['<<EOF', 'text', 'EOF'], false],
  ]) assert.equal(couldContinueConsoleEntry(lines), expected, JSON.stringify(lines));
});
