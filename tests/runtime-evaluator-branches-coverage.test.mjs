import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression, EvaluationError } from '../dist/runtime/evaluator.js';
import {
  dynamicType,
  listValue,
  nullValue,
  numberValue,
  numberType,
  mapValue,
  objectValue,
  stringType,
  stringValue,
  tupleValue,
  unknownValue,
} from '../dist/runtime/value.js';

function parse(source) {
  const result = parseHclExpression(source);
  assert.deepEqual(result.diagnostics, [], source);
  assert.ok(result.expression, source);
  return result.expression;
}

function evaluate(source, variables = {}, functions = {}, context = {}) {
  return evaluateExpression(parse(source), {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
    functions,
    ...context,
  });
}

function render(template) {
  return evaluate('templatestring(var.template, var.values)', {
    template: stringValue(template),
    values: objectValue(new Map()),
  });
}

test('covers custom function results, failures, and unknown arguments', () => {
  assert.equal(evaluate('custom(1)', {}, {
    custom: (args) => stringValue(`arguments:${args.length}`),
  }).value, 'arguments:1');
  assert.equal(evaluate('core::custom(1)', {}, {
    custom: (args) => stringValue(`arguments:${args.length}`),
  }).value, 'arguments:1');

  assert.throws(() => evaluate('custom()', {}, {
    custom: () => { throw 'custom failure'; },
  }), /custom failure/);

  const unknown = evaluate('custom(var.value)', {
    value: unknownValue(stringType, true),
  }, {
    custom: () => stringValue('unused'),
  });
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.type.kind, 'dynamic');
  assert.equal(unknown.sensitive, true);
});

test('covers logical errors, unknown comparisons, and both inclusive operators', () => {
  assert.throws(() => evaluate('1 && true'), /Expected a bool/);
  assert.throws(() => evaluate('true && 1'), /Expected a bool/);
  assert.equal(evaluate('1 <= 1').value, true);
  assert.equal(evaluate('2 <= 1').value, false);
  assert.equal(evaluate('2 >= 1').value, true);
  assert.equal(evaluate('1 >= 2').value, false);

  const comparison = evaluate('var.left <= var.right', {
    left: unknownValue({ kind: 'number' }),
    right: numberValue(1n),
  });
  assert.equal(comparison.state, 'unknown');
  assert.equal(comparison.type.kind, 'bool');
});

test('covers unsupported binary operators and nonstandard builtin failures', () => {
  const expression = parse('1 + 2');
  expression.operator = '**';
  assert.throws(() => evaluateExpression(expression), /Unsupported operator/);

  assert.throws(() => evaluate('upper(1)', {}, {
    upper: () => { throw new TypeError('custom type failure'); },
  }), /custom type failure/);
  assert.throws(() => evaluate('tobool(1)', {}, {
    tobool: () => { throw new EvaluationError('already evaluated'); },
  }), (error) => error instanceof EvaluationError && /already evaluated/.test(error.message));
});

test('covers malformed template sequences and whitespace trimming at the start', () => {
  assert.throws(() => render('before ${'), /Unterminated template interpolation/);
  assert.throws(() => render('before %{'), /Unterminated template directive/);
  assert.throws(() => render('%{ for value }body%{ endfor }'), /Invalid template for directive/);
  assert.throws(() => render('%{ endfor }'), /Invalid template directive/);
  assert.throws(() => render('%{# missing close'), /Unterminated template comment/);
  assert.equal(render('%{~ if true }selected%{ endif }').value, 'selected');
  assert.equal(render('%{# comment #}${"value"}').value, 'value');
  assert.equal(render('before%{# plain #}middle%{#~ trimmed ~#}after').value, 'beforemiddleafter');
  assert.equal(render('before%{# plain #~}middle #}after').value, 'beforemiddle #}after');
});

test('covers null and ephemeral merge input marks', () => {
  const ephemeralNull = { ...nullValue({ kind: 'map', elementType: stringType }), ephemeral: true };
  const merged = evaluate('merge(var.empty, { answer = "yes" })', { empty: ephemeralNull });
  assert.equal(merged.value.get('answer').value, 'yes');
  assert.equal(merged.ephemeral, undefined);

  const ephemeralMap = { ...objectValue(new Map([['discarded', stringValue('value')]])), ephemeral: true };
  const retained = evaluate('merge(var.value, { answer = "yes" })', { value: ephemeralMap });
  assert.equal(retained.ephemeral, true);
});

test('covers unknown-function arity and input-type validation across families', () => {
  const text = unknownValue(stringType);
  const invalid = objectValue(new Map());
  const cases = [
    ['abspath(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['file(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['fileset(".", var.value, "extra")', { value: text }, /requires exactly two arguments/],
    ['log(var.value)', { value: unknownValue({ kind: 'number' }) }, /requires exactly two numeric arguments/],
    ['pow(var.value, var.invalid)', { value: text, invalid }, /cannot be converted to number/],
    ['urlencode(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['uuidv5(var.value)', { value: text }, /requires exactly two arguments/],
    ['templatestring(var.value)', { value: text }, /requires exactly two arguments/],
    ['templatefile(var.value)', { value: text }, /requires exactly two arguments/],
    ['formatdate(var.value)', { value: text }, /requires exactly 2 arguments/],
    ['csvdecode(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['cidrsubnet(var.value, 1)', { value: text }, /requires exactly 3 arguments/],
    ['cidrnetmask(var.value, 1)', { value: text }, /requires exactly 1 arguments/],
    ['matchkeys(var.value, [])', { value: text }, /requires exactly 3 arguments/],
    ['transpose(var.value, {})', { value: text }, /requires exactly one argument/],
    ['sensitive(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['regex(var.value)', { value: text }, /requires exactly two arguments/],
    ['base64decode(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['textdecodebase64(var.value)', { value: text }, /requires exactly two arguments/],
    ['yamlencode(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['rsadecrypt(var.value)', { value: text }, /requires exactly two arguments/],
    ['yamldecode(var.value, "extra")', { value: text }, /requires exactly one argument/],
    ['alltrue(var.value, [])', { value: text }, /requires exactly one argument/],
    ['chunklist(var.value)', { value: text }, /requires exactly two arguments/],
    ['slice(var.value, 0)', { value: text }, /requires exactly three arguments/],
    ['tolist(var.value, [])', { value: text }, /requires exactly one argument/],
    ['toset(var.value, [])', { value: text }, /requires exactly one argument/],
    ['tomap(var.value, {})', { value: text }, /requires exactly one argument/],
  ];

  for (const [source, variables, expected] of cases) {
    assert.throws(() => evaluate(source, variables), expected, source);
  }
});

test('covers object iteration, null membership, and numeric range edges', () => {
  assert.equal(evaluate('(1 + 2)').value.numerator, 3n);
  assert.deepEqual(evaluate('[for value in [1, 2] : value * 2]').value.map((item) => item.value.numerator), [2n, 4n]);
  assert.deepEqual(evaluate('sort(["z", "a", "m"])').value.map((item) => item.value), ['a', 'm', 'z']);
  assert.deepEqual([...evaluate('transpose({ west = ["z"], east = ["a"] })').value.keys()], ['a', 'z']);
  assert.equal(evaluate('format("%#v", { z = 1, a = 2, m = 3 })').value, '{"a":2,"m":3,"z":1}');

  const rendered = evaluate('"%{ for key, value in var.items }${key}=${value};%{ endfor }"', {
    items: objectValue(new Map([
      ['z', numberValue(2n)],
      ['a', numberValue(1n)],
    ])),
  });
  assert.equal(rendered.value, 'a=1;z=2;');
  assert.equal(evaluate('contains([null], var.needle)', { needle: { ...nullValue(), type: stringType } }).value, true);
  assert.equal(evaluate('lookup({ "true" = "value" }, true)').value, 'value');
  assert.throws(() => evaluate('lookup({ answer = 1 }, {})'), /Cannot convert object to string/);
  assert.throws(() => evaluate('matchkeys(["a"], "not a list", ["a"])'), /requires lists for all arguments/);
  assert.deepEqual(evaluate('matchkeys(["a", "b"], ["a", "b"], ["b"])').value.map((item) => item.value), ['b']);
  assert.throws(() => evaluate('concat(var.values...)', {
    values: unknownValue({ kind: 'list', elementType: stringType }),
  }), /Expected a known collection value/);

  assert.equal(evaluate('one([1])').value.numerator, 1n);
  assert.equal(evaluate('one([])').state, 'null');
  assert.deepEqual(evaluate('range(3, 3)').value, []);
  assert.deepEqual(evaluate('range(0, 5, 2)').value.map((item) => item.value.numerator), [0n, 2n, 4n]);
  assert.deepEqual(evaluate('range(4, 0, -2)').value.map((item) => item.value.numerator), [4n, 2n]);
  assert.deepEqual(evaluate('range(3)').value.map((item) => item.value.numerator), [0n, 1n, 2n]);
  assert.throws(() => evaluate('range(0, 3, -1)'), /step must move from the start toward the limit/);
  assert.throws(() => evaluate('range(0, 1025)'), /range result exceeds 1024 elements/);
  assert.equal(evaluate('replace("ab", "", "-")').value, '-a-b-');
});

test('covers null, dynamic, and unknown evaluator type combinations', () => {
  assert.equal(evaluate('true ? null : "value"').type.kind, 'string');
  assert.equal(evaluate('true ? var.value : 1', { value: unknownValue(dynamicType) }).type.kind, 'number');
  assert.equal(evaluate('true ? [1] : null').type.kind, 'tuple');
  assert.equal(evaluate('true ? [1] : toset([2])').type.kind, 'set');
  assert.equal(evaluate('true ? toset([1]) : toset([2])').type.kind, 'set');
  assert.equal(evaluate('true ? tomap({ first = 1 }) : { second = "two" }').type.kind, 'map');
  assert.throws(() => evaluate('true ? tomap({ first = 1 }) : ["two"]'), /do not have a common type/);

  const unknownObject = unknownValue({ kind: 'object', attributes: new Map([['present', numberType]]) });
  assert.equal(evaluate('lookup(var.value, "present")', { value: unknownObject }).type.kind, 'number');
  assert.equal(evaluate('lookup(var.value, "missing", "fallback")', { value: unknownObject }).value, 'fallback');
  assert.throws(() => evaluate('lookup(var.value)', { value: unknownObject }), /requires two or three arguments/);
  assert.throws(() => evaluate('lookup(var.value, "missing")', {
    value: unknownValue({ kind: 'object', attributes: new Map() }),
  }), /does not have an attribute named/);
  assert.equal(evaluate('length(var.value)', { value: unknownValue({ kind: 'object', attributes: new Map([['a', numberType]]) }) }).value.numerator, 1n);
  assert.equal(evaluate('keys(var.value)', { value: unknownValue({ kind: 'object', attributes: new Map([['a', numberType]]) }) }).value[0].value, 'a');
  assert.equal(evaluate('values(var.value)', { value: unknownValue({ kind: 'map', elementType: stringType }) }).type.kind, 'list');

  assert.throws(() => evaluate('try()'), /requires at least one argument/);
  assert.throws(() => evaluate('can()'), /requires exactly one argument/);
  assert.equal(evaluate('can(var.value)', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('alltrue(var.value)', { value: unknownValue(dynamicType) }).type.kind, 'bool');
  assert.throws(() => evaluate('alltrue(var.value)', { value: unknownValue(stringType) }), /requires a list, tuple, or set/);
  assert.equal(evaluate('parseint(var.value, var.base)', {
    value: unknownValue(stringType), base: unknownValue(numberType),
  }).state, 'unknown');
  assert.throws(() => evaluate('signum(var.value, 1)', { value: unknownValue(numberType) }), /requires exactly one argument/);
  assert.throws(() => evaluate('sum(var.value, 1)', { value: unknownValue(numberType) }), /requires exactly one argument/);
  assert.throws(() => evaluate('element(var.value, 0)', { value: unknownValue({ kind: 'set', elementType: stringType }) }), /requires a list or tuple/);

  const transposed = evaluate('transpose(var.value)', {
    value: mapValue(new Map([
      ['right', listValue([stringValue('common')])],
      ['left', tupleValue([stringValue('common')])],
    ])),
  });
  assert.deepEqual([...transposed.value.keys()], ['common']);
  assert.deepEqual(transposed.value.get('common').value.map((item) => item.value), ['left', 'right']);
  const converted = evaluate('transpose({ west = [1], east = ["1"] })');
  assert.deepEqual(converted.value.get('1').value.map((item) => item.value), ['east', 'west']);
});

test('covers guarded template calls, logical unknowns, and scalar edge failures', () => {
  assert.throws(() => render('${templatefile("ignored.tftpl", {})}'), /cannot be called from within a template function/);
  assert.throws(() => render('${templatestring(inner, {})}', { inner: stringValue('${name}') }),
    /cannot be called from within a template function/);

  const unknownBoolean = unknownValue({ kind: 'bool' });
  assert.equal(evaluate('var.value && true', { value: unknownBoolean }).state, 'unknown');
  assert.equal(evaluate('var.value || false', { value: unknownBoolean }).state, 'unknown');
  assert.equal(evaluate('var.value && false', { value: unknownBoolean }).value, false);
  assert.equal(evaluate('var.value || true', { value: unknownBoolean }).value, true);
  assert.equal(evaluate('true && true').value, true);
  assert.equal(evaluate('false || false').value, false);

  assert.throws(() => evaluate('try(custom())', {}, {
    custom: () => { throw 'non-error failure'; },
  }), /non-error failure/);
  assert.throws(() => evaluate('signum(9223372036854775808)'), /signed 64-bit integer/);
  assert.throws(() => evaluate('jsondecode("{\\"answer\\":1,\\"answer\\":2}")'), /Duplicate JSON object key/);
  assert.throws(() => evaluate('yamldecode(null)'), /YAML source code cannot be null/);
  assert.equal(evaluate('jsonencode(var.value)', { value: unknownValue(numberType) }).state, 'unknown');
  assert.equal(evaluate('transpose({})').value.size, 0);
  const nestedUnknownTranspose = evaluate('transpose({ a = [var.value] })', {
    value: unknownValue(stringType),
  });
  assert.equal(nestedUnknownTranspose.state, 'unknown');
  assert.equal(nestedUnknownTranspose.type.kind, 'map');
  assert.equal(evaluate('format("%#v", { nested = var.value })', {
    value: unknownValue(stringType),
  }).state, 'unknown');
  assert.throws(() => evaluate('sum([])'), /must not be empty/);
  assert.equal(evaluate('setproduct(toset([]), toset(["x"]))').value.length, 0);
  assert.equal(evaluate('true ? toset([1]) : [1, 2]').type.kind, 'set');
  assert.equal(evaluate('title("ǆungla")').value, 'ǅungla');
  assert.equal(evaluate('title("ǳungla")').value, 'ǲungla');
  assert.equal(evaluate('title("ᾀθήνα")').value, 'ᾈθήνα');
  assert.equal(evaluate('title("აბგ")').value, 'აბგ');
  for (const codePoint of [0x10fd, 0x10d70, 0x16ebb]) {
    const character = String.fromCodePoint(codePoint);
    assert.equal(evaluate('title(var.value)', { value: stringValue(character) }).value, character);
  }

  const segmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  try {
    Object.defineProperty(Intl, 'Segmenter', { ...segmenter, value: undefined });
    assert.equal(evaluate('strrev("a😀")').value, '😀a');
    assert.equal(evaluate('format("%3.2s", "😀abc")').value, ' 😀a');
  } finally {
    Object.defineProperty(Intl, 'Segmenter', segmenter);
  }
});

test('reports unknown functions and null values in strict scalar contexts', () => {
  assert.throws(() => evaluate('missing_function()'), /Call to unknown function/u);
  assert.throws(() => evaluate('null + 1'), /Expected a number, got null/u);
  assert.equal(evaluate('null && true').value, false);
  assert.equal(evaluate('contains([1, 2], 3)').value, false);
});

test('covers remaining public evaluator edges for unknown values and collections', () => {
  assert.throws(() => evaluate('var.value ? true : false', { value: nullValue() }), /Conditional expression requires a bool condition/u);

  assert.equal(evaluate('true ? [1] : toset([2])').type.kind, 'set');
  assert.equal(evaluate('true ? toset([1]) : [2]').type.kind, 'set');
  assert.equal(evaluate('chunklist([1, 2, 3], 2)').value[0].type.elementType.kind, 'number');
  assert.equal(evaluate('values({ first = 1, second = 2 })').type.kind, 'tuple');
  assert.equal(evaluate('matchkeys([1], [toset([1])], [[1]])').value[0].value.numerator, 1n);
  assert.deepEqual(evaluate('setintersection(toset([1, 2]), toset([2, 3]))').value.map((item) => item.value.numerator), [2n]);
  assert.deepEqual(evaluate('setsubtract(toset([1, 2]), toset([2]))').value.map((item) => item.value.numerator), [1n]);
  assert.equal(evaluate('setintersection(var.values, toset(["x"]))', {
    values: unknownValue({ kind: 'set', elementType: stringType }),
  }).state, 'unknown');

  assert.equal(evaluate('yamlencode(var.value)', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('yamlencode(var.value)', {
    value: objectValue(new Map([['nested', unknownValue(stringType)]])),
  }).state, 'unknown');
  assert.equal(evaluate('plantimestamp()', {}, {}, { planTimestamp: '2024-01-02T03:04:05Z' }).value, '2024-01-02T03:04:05Z');
  assert.match(evaluate('plantimestamp()').value, /^\d{4}-\d\d-\d\dT/u);
  assert.equal(evaluate('regex("a", "a")').value, 'a');
  assert.equal(evaluate('replace("aba", "/(?<letter>a)/", "$letter-$$")').value, 'a-$ba-$');
  assert.equal(evaluate('replace("a", "/(a)/", "$2")').value, '');
  assert.equal(evaluate('format("%v", 0)').value, '0');
  assert.equal(evaluate('format("%s", "same")').value, 'same');
  assert.equal(evaluate('format("%.2f", 1.5)').value, '1.50');
  assert.match(evaluate('format("%e", 0.000001)').value, /e-06$/u);
});
