import assert from 'node:assert/strict';
import test from 'node:test';
import { isHclIdentifier, tokenize } from '../dist/hcl/lexer.js';

test('tokenizes identifiers, numbers, punctuation, comments, and newlines', () => {
  const result = tokenize('alpha beta-name λambda\r\n12 1.25 1e-2 ... => == != <= >= && || :: << >> @\n# hash\n// slash\n/* block\ncomment */', 'tokens.tf', {
    includeComments: true,
  });
  assert.deepEqual(result.tokens.filter((item) => item.kind === 'identifier').map((item) => item.text), [
    'alpha', 'beta-name', 'λambda',
  ]);
  assert.deepEqual(result.tokens.filter((item) => item.kind === 'number').map((item) => item.text), [
    '12', '1.25', '1e-2',
  ]);
  assert.deepEqual(result.tokens.filter((item) => item.kind === 'comment').map((item) => item.text), [
    '# hash', '// slash', '/* block\ncomment */',
  ]);
  assert.ok(result.tokens.filter((item) => item.kind === 'punctuation').some((item) => item.text === '...'));
  assert.ok(result.tokens.some((item) => item.kind === 'newline' && item.range.start.line === 1));
  assert.deepEqual(result.diagnostics.map((item) => item.summary), [
    'Heredoc introducer requires a delimiter',
    'Unexpected character "@"',
  ]);
  assert.equal(result.tokens.at(-1).kind, 'eof');
  assert.equal(tokenize('{}[]().,:?=+-*/%!<>').diagnostics.length, 0);

  const omitted = tokenize('# hidden\n/* hidden */', 'comments.tf');
  assert.equal(omitted.tokens.some((item) => item.kind === 'comment'), false);
  assert.equal(isHclIdentifier('λambda-name_2'), true);
  assert.equal(isHclIdentifier('2starts-with-number'), false);
  assert.equal(isHclIdentifier('contains space'), false);
});

test('decodes quoted string escapes and preserves escaped template markers', () => {
  const result = tokenize('"line\\nreturn\\rtab\\tquote\\"slash\\\\unicode\\u03bbface\\U0001F600 $${literal} %%{directive} ${1 + 2}"');
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.tokens[0].kind, 'string');
  assert.equal(result.tokens[0].value, 'line\nreturn\rtab\tquote"slash\\unicodeλface😀 $${literal} %%{directive} ${1 + 2}');

  const multilineTemplate = tokenize('"${1 +\n2}"');
  assert.deepEqual(multilineTemplate.diagnostics, []);
  assert.equal(multilineTemplate.tokens[0].value, '${1 +\n2}');
});

test('reports invalid, unterminated, and newline-containing strings', () => {
  const invalidEscape = tokenize('"bad\\q"');
  assert.ok(invalidEscape.diagnostics.some((item) => item.summary.includes('Invalid string escape')));

  const invalidUnicode = tokenize('"\\u12xz" "\\U00110000" "\\uD800"');
  assert.equal(invalidUnicode.diagnostics.filter((item) => item.summary.includes('Invalid Unicode')).length, 1);
  assert.equal(invalidUnicode.diagnostics.filter((item) => item.summary.includes('outside the valid code point range')).length, 2);

  const literalNewline = tokenize('"first\nsecond"');
  assert.ok(literalNewline.diagnostics.some((item) => item.summary.includes('literal newline')));
  assert.ok(literalNewline.diagnostics.some((item) => item.summary.includes('Unterminated quoted string')));

  const unterminatedTemplate = tokenize('"${unclosed"');
  assert.ok(unterminatedTemplate.diagnostics.some((item) => item.summary.includes('Unterminated template sequence')));
});

test('reads regular and indented heredocs and diagnoses malformed delimiters', () => {
  const regular = tokenize('<<EOF\nfirst\nsecond\nEOF\n');
  assert.deepEqual(regular.diagnostics, []);
  assert.equal(regular.tokens[0].kind, 'heredoc');
  assert.equal(regular.tokens[0].value, 'first\nsecond\n');

  const indented = tokenize('<<- EOF\n    first\n      second\n  EOF\n');
  assert.deepEqual(indented.diagnostics, []);
  assert.equal(indented.tokens[0].value, 'first\n  second\n');

  const blankIndented = tokenize('<<-EOF\n\nEOF');
  assert.equal(blankIndented.tokens[0].value, '\n');

  const missingLabel = tokenize('<< \n');
  assert.ok(missingLabel.diagnostics.some((item) => item.summary.includes('requires a delimiter')));
  assert.equal(missingLabel.tokens[0].text, '<<');

  const missingNewline = tokenize('<<EOF body');
  assert.ok(missingNewline.diagnostics.some((item) => item.summary.includes('must be followed by a newline')));
  assert.equal(missingNewline.tokens[0].value, '');

  const missingTerminator = tokenize('<<EOF\nbody');
  assert.ok(missingTerminator.diagnostics.some((item) => item.summary.includes('was not found')));
  assert.equal(missingTerminator.tokens[0].value, 'body');
});

test('handles CRLF inside comments and reports unterminated block comments', () => {
  const comments = tokenize('/* first\r\nsecond */\r\n# final', 'comments.tf', { includeComments: true });
  assert.deepEqual(comments.diagnostics, []);
  assert.equal(comments.tokens.find((item) => item.kind === 'comment')?.range.end.line, 2);
  assert.equal(comments.tokens.filter((item) => item.kind === 'newline').length, 1);

  const unterminated = tokenize('/* unfinished\ncomment', 'comments.tf', { includeComments: true });
  assert.ok(unterminated.diagnostics.some((item) => item.summary.includes('Unterminated block comment')));
  assert.ok(unterminated.tokens.some((item) => item.kind === 'comment'));
});
