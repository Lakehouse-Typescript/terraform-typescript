import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  boolType,
  booleanValue,
  listValue,
  nullValue,
  numberValue,
  objectValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
  });
}

function render(template, variables = {}) {
  return evaluate('templatestring(var.template, var.values)', {
    template: stringValue(template),
    values: objectValue(new Map(Object.entries(variables))),
  });
}

test('renders template condition branches, loops, comments, and escaped markers', () => {
  assert.equal(render('%{ if first }first%{ elseif second }second%{ else }fallback%{ endif }', {
    first: booleanValue(false), second: booleanValue(true),
  }).value, 'second');
  assert.equal(render('%{ if first }first%{ else }fallback%{ endif }', {
    first: booleanValue(true),
  }).value, 'first');
  assert.equal(render('%{ if first }first%{ else }fallback%{ endif }', {
    first: booleanValue(false),
  }).value, 'fallback');
  assert.equal(render('%{ for key, value in values }${key}=${value};%{ endfor }', {
    values: objectValue(new Map([['west', stringValue('w')], ['east', stringValue('e')]])),
  }).value, 'east=e;west=w;');
  assert.equal(render('%{ for value in values }${value}%{ endfor }', {
    values: listValue([stringValue('a'), stringValue('b')]),
  }).value, 'ab');
  assert.equal(render('left%{# ignored #}right').value, 'leftright');
  assert.equal(render('left%{~# ignored #~}   right').value, 'leftright');
  assert.equal(render('$${literal} and %%{ literal }').value, '${literal} and %{ literal }');
});

test('trims template whitespace around branches, loops, and interpolations', () => {
  assert.equal(render('start  %{~ if enabled ~}  selected  %{~ endif ~}   end', {
    enabled: booleanValue(true),
  }).value, 'startselectedend');
  assert.equal(render('  %{~ for value in values ~}  ${value}  %{~ endfor ~}  ', {
    values: listValue([stringValue('a'), stringValue('b')]),
  }).value, 'ab');
  assert.equal(render('left   ${~value~}   right', { value: stringValue('middle') }).value, 'leftmiddleright');
  assert.equal(render('line\n%{~# comment #~}\nnext').value, 'linenext');
});

test('preserves sensitive, ephemeral, and unknown template values', () => {
  const sensitive = render('value=${secret}', { secret: stringValue('hidden', true) });
  assert.equal(sensitive.value, 'value=hidden');
  assert.equal(sensitive.sensitive, true);

  const ephemeralValue = { ...stringValue('temporary'), ephemeral: true };
  const ephemeral = render('${value}', { value: ephemeralValue });
  assert.equal(ephemeral.value, 'temporary');
  assert.equal(ephemeral.ephemeral, true);

  const unknown = render('${value}', { value: unknownValue(stringType, true) });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.sensitive, true);

  const unknownCondition = render('%{ if enabled }yes%{ else }no%{ endif }', {
    enabled: unknownValue(boolType, true),
  });
  assert.equal(unknownCondition.state, 'unknown');
  assert.equal(unknownCondition.sensitive, true);

  const unknownCollection = render('%{ for value in values }${value}%{ endfor }', {
    values: unknownValue({ kind: 'list', elementType: stringType }),
  });
  assert.equal(unknownCollection.state, 'unknown');
});

test('rejects invalid template directives, expressions, and nested template functions', () => {
  assert.throws(() => render('%{ unknown }'), /Invalid template directive/);
  assert.throws(() => render('%{ if true }missing close'), /Unterminated template/);
  assert.throws(() => render('%{ for value in [1] }missing close'), /Unterminated template/);
  assert.throws(() => render('%{ else }'), /Invalid template directive/);
  assert.throws(() => render('%{ if true }x%{ else }y%{ elseif true }z%{ endif }'), /else directive must be followed by endif/);
  assert.throws(() => render('%{ if ( }broken%{ endif }'), /Expected expression/);
  assert.throws(() => render('${file("secret.txt")}'), /Cannot use filesystem access function file/);
  assert.throws(() => render('${templatestring(template, {})}'), /cannot be called from within a template function/);
  assert.throws(() => evaluate('templatestring("literal", {})'), /direct reference to a string value/);
});

test('preserves null rendering and validates template call inputs', () => {
  assert.throws(() => render('${value}', { value: nullValue() }), /result of the templatestring template is null/);
  assert.throws(() => render('${value}!', { value: nullValue() }), /Cannot include a null value/);
  const unknownTemplate = evaluate('templatestring(var.template, var.values)', {
    template: unknownValue(stringType), values: objectValue(new Map()),
  });
  assert.equal(unknownTemplate.state, 'unknown');
  assert.deepEqual(unknownTemplate.type, stringType);
  assert.throws(() => evaluate('templatestring(var.template, var.values)', {
    template: stringValue('value'), values: stringValue('not an object'),
  }), /requires an object for its vars/);
  assert.throws(() => evaluate('templatestring(var.template, var.values)', {
    template: stringValue('${null}'), values: objectValue(new Map()),
  }), /result of the templatestring template is null/);
  assert.equal(render('${value}', { value: numberValue(2n) }).value, '2');
});

test('covers quoted template escapes and incomplete nested directives', () => {
  const quoted = evaluate('"first\\n${var.value}"', { value: stringValue('second') });
  assert.equal(quoted.value, 'first\nsecond');

  assert.throws(() => render('%{ for value in [1] }${value}'), /Unterminated template endfor directive/);
  assert.throws(() => render('%{ if true }first%{ else }second'), /Unterminated template elseif\/else\/endif directive/);
  assert.throws(() => render('%{ if true }first%{ elseif }second%{ endif }'), /Expected expression/);
  assert.throws(() => render('%{ for value in }${value}%{ endfor }'), /Invalid template for directive/);
  assert.throws(() => render('%{ ! }'), /Invalid template directive/);
  assert.throws(() => render('${value'), /Unterminated template interpolation/);
  assert.throws(() => render('%{ if true }value%{ endif'), /Unterminated template directive/);
});
