import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression, withTerraformPlanEvaluation } from '../dist/runtime/evaluator.js';
import {
  dynamicType,
  listValue,
  numberType,
  numberValue,
  objectValue,
  stringType,
  stringValue,
  unknownValue,
} from '../dist/runtime/value.js';

function evaluate(source, variables = {}, context = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
    ...context,
  });
}

test('validates unknown evaluator arguments for string and numeric functions', () => {
  const object = unknownValue({ kind: 'object', attributes: new Map() });
  const cases = [
    ['format(var.value, 1)', { value: object }, /requires a string format argument/],
    ['pow(var.value, {})', { value: unknownValue(numberType) }, /Value of type object cannot be converted to number/],
    ['urlencode(var.value)', { value: object }, /requires a string argument/],
    ['templatefile(var.path, {})', { path: object }, /requires a string path argument/],
    ['timecmp(var.value)', { value: unknownValue(stringType) }, /requires exactly 2 arguments/],
    ['timecmp(var.value, {})', { value: unknownValue(stringType) }, /requires string arguments/],
    ['rsadecrypt(var.value, "key")', { value: object }, /requires string ciphertext and private key arguments/],
    ['yamldecode(var.value)', { value: object }, /requires a string argument/],
  ];

  for (const [source, variables, expected] of cases) {
    assert.throws(() => evaluate(source, variables), expected, source);
  }
});

test('covers unknown lookup, index, collection conversion, and selection paths', () => {
  assert.throws(() => evaluate('lookup(var.value, "missing")', {
    value: unknownValue({ kind: 'object', attributes: new Map([['present', numberType]]) }),
  }), /does not have an attribute named/);
  assert.throws(() => evaluate('index(var.values, "key")', {
    values: unknownValue({ kind: 'object', attributes: new Map() }),
  }), /requires a list or tuple/);
  assert.throws(() => evaluate('sum(var.values)', {
    values: unknownValue({ kind: 'object', attributes: new Map() }),
  }), /requires a list or set of numbers/);
  assert.throws(() => evaluate('sum(var.values)', {
    values: unknownValue({ kind: 'tuple', elements: [] }),
  }), /must not be empty/);
  assert.throws(() => evaluate('tolist(var.values)', {
    values: unknownValue({ kind: 'object', attributes: new Map() }),
  }), /requires a tuple, list, or set/);
  assert.throws(() => evaluate('setsubtract(var.values)', {
    values: unknownValue({ kind: 'set', elementType: stringType }),
  }), /requires exactly two arguments/);
  assert.throws(() => evaluate('one(var.values)', {
    values: unknownValue({ kind: 'tuple', elements: [stringType, numberType] }),
  }), /Expected zero or one element/);
  assert.equal(evaluate('keys(var.value)', {
    value: unknownValue(stringType),
  }).state, 'unknown');
  assert.equal(evaluate('values(var.value)', {
    value: unknownValue(numberType),
  }).state, 'unknown');
  assert.equal(evaluate('setunion(var.value)', {
    value: unknownValue(stringType),
  }).type.kind, 'set');
  assert.equal(evaluate('one(var.value)', {
    value: unknownValue(numberType),
  }).type.kind, 'dynamic');
  assert.equal(evaluate('element(var.value, 0)', {
    value: unknownValue(numberType),
  }).type.kind, 'dynamic');
  assert.equal(evaluate('nonsensitive(var.value)', {
    value: unknownValue(stringType),
  }).sensitive, false);
});

test('covers known collection, template, regex, and CIDR edge paths', async () => {
  assert.throws(() => evaluate('toset(["x"])[0]'), /Elements of a set cannot be indexed/);
  assert.throws(() => evaluate('var.values[var.index]', {
    values: unknownValue({ kind: 'set', elementType: stringType }),
    index: unknownValue(numberType),
  }), /Elements of a set cannot be indexed/);
  assert.throws(() => evaluate('lookup(1, "key")'), /Expected an object, got number/);
  assert.throws(() => evaluate('abs("not-a-number")'), /Expected a number, got string/);
  assert.throws(() => evaluate('abs(null)'), /Expected a number, got null/);
  assert.throws(() => evaluate('!1'), /Expected a bool, got number/);
  assert.throws(() => evaluate('!null'), /Expected a bool, got null/);
  assert.throws(() => evaluate('alltrue([1])'), /Expected a bool or string, got number/);
  assert.equal(evaluate('lookup({ answer = "yes" }, "answer")').value, 'yes');
  assert.equal(evaluate('lookup({ answer = "yes" }, "missing", "fallback")').value, 'fallback');
  assert.throws(() => evaluate('lookup({ answer = "yes" }, "missing")'), /Key "missing" does not exist/);
  assert.equal(evaluate('lookup({ answer = "yes" }, "answer", var.fallback)', {
    fallback: unknownValue(stringType),
  }).value, 'yes');
  assert.equal(evaluate('lookup({ answer = "yes" }, "missing", var.fallback)', {
    fallback: unknownValue(stringType),
  }).state, 'unknown');

  const unknownList = { kind: 'list', elementType: stringType };
  assert.equal(evaluate('coalescelist(null, var.values)', {
    values: unknownValue(unknownList),
  }).state, 'unknown');
  assert.throws(() => evaluate('coalescelist([], [])'), /has no non-null arguments/);
  assert.throws(() => evaluate('coalescelist(1, var.values)', {
    values: unknownValue(unknownList),
  }), /arguments must be lists or tuples/);
  assert.equal(evaluate('coalescelist([], var.values)', {
    values: unknownValue(unknownList),
  }).state, 'unknown');
  assert.equal(evaluate('coalescelist(null, ["fallback"], var.values)', {
    values: unknownValue(unknownList),
  }).value[0].value, 'fallback');
  assert.equal(evaluate('tolist(var.values)', { values: unknownValue(dynamicType) }).type.kind, 'list');
  assert.equal(evaluate('lookup(var.value, "missing", "fallback")', {
    value: unknownValue({ kind: 'object', attributes: new Map([['answer', stringType]]) }),
  }).value, 'fallback');
  assert.equal(evaluate('lookup(var.value, var.key)', {
    value: unknownValue(dynamicType), key: unknownValue(stringType),
  }).state, 'unknown');
  assert.equal(evaluate('lookup(var.value, "key")', {
    value: unknownValue(numberType),
  }).state, 'unknown');
  assert.deepEqual(evaluate('element(var.values, -1)', {
    values: unknownValue({ kind: 'tuple', elements: [numberType, numberType] }),
  }).type, numberType);
  assert.equal(evaluate('matchkeys(["a"], ["a"], [var.search])', {
    search: unknownValue(stringType),
  }).value.length, 0);
  assert.equal(evaluate('matchkeys([var.value], ["a"], ["a"])', {
    value: unknownValue(stringType),
  }).state, 'unknown');
  assert.equal(evaluate('setproduct(toset(["a"]), toset([1]))').type.kind, 'set');
  for (const [name, expression] of [
    ['setintersection', 'setintersection([var.value])'],
    ['setsubtract', 'setsubtract([var.value], ["a"])'],
    ['setunion', 'setunion(["a", var.value])'],
  ]) {
    assert.equal(evaluate(expression, { value: unknownValue(stringType) }).state, 'unknown', name);
  }
  assert.throws(() => evaluate('setunion([1], [true])'), /single compatible type/);

  assert.throws(() => evaluate('concat(1)'), /concat arguments must be lists or tuples/);
  assert.throws(() => evaluate('index("not a sequence", "value")'), /requires a list or tuple/);
  assert.throws(() => evaluate('slice([1], 0, 2)'), /Invalid slice range/);
  assert.throws(() => evaluate('sum([var.value])', {
    value: unknownValue({ kind: 'object', attributes: new Map() }),
  }), /must contain only numbers/);
  assert.equal(evaluate('sum([var.value])', { value: unknownValue(numberType) }).state, 'unknown');
  assert.throws(() => evaluate('tolist(1)'), /requires a tuple, list, or set/);
  assert.throws(() => evaluate('toset(1)'), /requires a tuple, list, or set/);
  assert.equal(evaluate('join(",", ["a", "b"])').value, 'a,b');
  assert.equal(evaluate('ceil(1.1)').value.numerator, 2n);
  assert.equal(evaluate('floor(1.9)').value.numerator, 1n);
  assert.equal(evaluate('cidrhost("10.0.0.0/24", 2)').value, '10.0.0.2');
  assert.equal(evaluate('cidrnetmask("10.0.0.0/24")').value, '255.255.255.0');
  assert.equal(evaluate('formatdate("YYYY", "2020-01-01T00:00:00Z")').value, '2020');

  const ephemeralList = listValue([stringValue('match')]);
  ephemeralList.ephemeral = true;
  assert.equal(evaluate('index(var.values, "match")', { values: ephemeralList }).ephemeral, true);
  assert.throws(() => evaluate('templatefile("template.tftpl", 1)'), /requires an object for its vars/);
  assert.throws(() => evaluate('templatestring(var.template, {})', { template: numberValue(1n) }), /requires a known string template/);
  assert.throws(() => evaluate('templatestring(var.template, { "bad-name" = 1 })', {
    template: stringValue('${name}'),
  }), /Invalid template variable name/);

  assert.equal(evaluate('format("%s", [var.value])', {
    value: unknownValue(stringType),
  }).state, 'unknown');
  assert.equal(evaluate('replace("a", "/(?<word>a)/", "$$")').value, '$');
  assert.equal(evaluate('replace("a", "/(?<word>a)/", "$?")').value, '$?');
  assert.throws(() => evaluate(`regex(${JSON.stringify('\\')}, "x")`), /Invalid regular expression/);
  assert.throws(() => evaluate(`regex(${JSON.stringify('\\1')}, "x")`), /Backreferences are not supported/);
  assert.equal(evaluate(`regex(${JSON.stringify('\\Afoo')}, "foo")`).value, 'foo');
  assert.equal(evaluate(`regex(${JSON.stringify('\\s')}, " ")`).value, ' ');
  assert.equal(evaluate(`regex(${JSON.stringify('\\S')}, "a")`).value, 'a');
  assert.equal(evaluate(`regex(${JSON.stringify('\\d')}, "2")`).value, '2');
  assert.throws(() => evaluate('regex("(?=a)", "a")'), /Lookaround and atomic groups/);
  assert.throws(() => evaluate('regex("(?P<bad-name>a)", "a")'), /Invalid named capture/);
  assert.equal(evaluate('title("terraform")').value, 'Terraform');
  assert.equal(evaluate('format("%v", true)').value, 'true');
  assert.equal(evaluate('format("%f", 0.1)').value, '0.100000');
  assert.throws(() => evaluate('format("%d", {})'), /unsupported value for/);
  assert.throws(() => evaluate('try(lookup({ a = 1 }, "missing"), lookup({ b = 2 }, "absent"))'), /Key "absent" does not exist/);

  await assert.rejects(withTerraformPlanEvaluation(async () => evaluate('bcrypt()')), /takes one or two arguments/);
  await assert.rejects(withTerraformPlanEvaluation(async () => evaluate('bcrypt(null)')), /does not accept a null password/);
  await assert.rejects(withTerraformPlanEvaluation(async () => evaluate('bcrypt("x", null)')), /cost must not be null/);
});

test('covers unknown templates, conversion boundaries, and malformed function inputs', () => {
  assert.equal(evaluate('"${var.value}"', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('"${null}"').state, 'null');
  assert.equal(evaluate('abs(var.value)', { value: unknownValue(numberType) }).state, 'unknown');
  assert.equal(evaluate('var.value ? 1 : 2', { value: unknownValue({ kind: 'bool' }) }).state, 'unknown');
  assert.throws(() => evaluate('convert("word", number)'), /cannot be converted to number/u);
  assert.throws(() => evaluate('format("%s", null)'), /null value cannot be formatted/u);
  assert.throws(() => evaluate('format("%h", 1)'), /unsupported format verb/u);
  assert.throws(() => evaluate('jsondecode("[")'), /JSON/u);
  assert.throws(() => evaluate('regex("(", "x")'), /Invalid regular expression pattern/u);
});

test('formats Terraform string, boolean, integer, and floating-point verbs', () => {
  for (const expression of [
    'format("%v", 1)',
    'format("%#v", { answer = 42 })',
    'format("%s", "text")',
    'format("%q", "text")',
    'format("%t", true)',
    'format("%b", 10)',
    'format("%d", 10)',
    'format("%o", 10)',
    'format("%x", 255)',
    'format("%X", 255)',
    'format("%e", 12345)',
    'format("%E", 0.00123)',
    'format("%f", 0.1)',
    'format("%g", 12345)',
    'format("%G", 0.0000123)',
    'format("%+08.2f", -1.25)',
    'format("%-8.2f", 1.25)',
    'format("% 8.2f", 1.25)',
  ]) {
    const result = evaluate(expression);
    assert.equal(result.type.kind, 'string', expression);
    assert.equal(result.state, 'known', expression);
  }

  assert.equal(evaluate('format("%#v", { answer = 42 })').value, '{"answer":42}');
  assert.equal(evaluate('format("%+d", 3)').value, '+3');
  assert.throws(() => evaluate('format("plain", 1)'), /too many arguments/u);
  assert.throws(() => evaluate('format("%d")'), /not enough arguments/u);
});

test('covers custom function failures, object ordering, template branches, and numeric boundaries', () => {
  const customCall = parseHclExpression('explode()');
  assert.deepEqual(customCall.diagnostics, []);
  assert.ok(customCall.expression);
  assert.throws(() => evaluateExpression(customCall.expression, {
    functions: { explode: () => { throw 'custom failure'; } },
  }), /custom failure/u);

  assert.equal(evaluate('format("%v", 0)').value, '0');
  assert.equal(evaluate('format("%.0f", 1.5)').value, '2');
  assert.equal(evaluate('format("%.3e", 1000)').value, '1.000e+03');
  assert.equal(evaluate('format("%.4g", 0.0000123)').value, '1.23e-05');
  assert.equal(evaluate('format("%.4g", 12.3)').value, '12.3');
  assert.equal(evaluate('format("%#v", { z = 1, a = 2 })').value, '{"a":2,"z":1}');

  assert.equal(evaluate('"%{ if true }yes%{ endif }"').value, 'yes');
  assert.equal(evaluate('"%{ for key, value in { z = 1, a = 2 } }${key}${value}%{ endfor }"').value, 'a2z1');

  assert.equal(evaluate('setunion([])').type.kind, 'set');
  assert.equal(evaluate('setintersection([1], [1])').value[0].value.numerator, 1n);
  assert.throws(() => evaluate('setunion([1], [true])'), /single compatible type/u);
  assert.equal(evaluate('jsonencode({ z = 1, a = 2 })').value, '{"a":2,"z":1}');
  assert.throws(() => evaluate('jsondecode("not-json")'), /JSON/u);
});

test('transposes known maps and rejects null or non-list entries', () => {
  const transposed = evaluate('transpose({ z = ["shared", "z-only"], a = ["shared"], m = ["middle"] })');
  assert.deepEqual([...transposed.value.keys()], ['middle', 'shared', 'z-only']);
  assert.deepEqual(transposed.value.get('shared').value.map((item) => item.value), ['a', 'z']);
  assert.equal(evaluate('transpose(var.value)', { value: unknownValue({ kind: 'map', elementType: { kind: 'list', elementType: stringType } }) }).state,
    'unknown');
  assert.throws(() => evaluate('transpose({ item = null })'), /null list/u);
  assert.throws(() => evaluate('transpose({ item = [null] })'), /null strings/u);
  assert.throws(() => evaluate('transpose({ item = "value" })'), /map of lists of strings/u);
});

test('covers empty collections, conversion fallbacks, and named regex captures', () => {
  assert.deepEqual(evaluate('chunklist([], 0)').value, []);
  assert.deepEqual(evaluate('chunklist(["a", "b"], 0)').value.map((chunk) => chunk.value.map((item) => item.value)), [['a', 'b']]);
  assert.deepEqual(evaluate('concat([1], [2])').value.map((item) => item.value.numerator), [1n, 2n]);
  assert.equal(evaluate('setproduct([1], ["a"])').type.kind, 'list');
  assert.deepEqual(evaluate('values({ z = 1, a = 2 })').value.map((item) => item.value.numerator), [2n, 1n]);
  assert.equal(evaluate('format("%#v", null)').value, 'null');
  assert.equal(evaluate('format("%#v", { nested = var.value })', { value: unknownValue(stringType) }).state, 'unknown');
  assert.equal(evaluate('regex("(?<word>a)", "a")').value.get('word').value, 'a');
});

test('handles nested template references, sensitive file paths, and wrapped function failures', () => {
  const template = objectValue(new Map([['contents', stringValue('hello ${name}')]]));
  assert.equal(evaluate('templatestring(var.templates.contents, { name = "world" })', { templates: template }).value,
    'hello world');

  assert.throws(() => evaluate('file(var.path)', {
    path: stringValue('/tmp/terraform-sensitive-file-that-does-not-exist', true),
  }), /no file exists at \(sensitive value\)/u);

  const parsed = parseHclExpression('try(explode())');
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  assert.throws(() => evaluateExpression(parsed.expression, {
    functions: { explode: () => { throw 'non-error failure'; } },
  }), /non-error failure/u);
});

test('covers reachable template, collection, and plan-time evaluator edges', () => {
  const templates = objectValue(new Map([['contents', stringValue('${name}')]]));
  assert.equal(evaluate('templatestring(var.templates["contents"], { name = "world" })', { templates }).value, 'world');
  assert.throws(() => evaluate('templatestring(var.template, {})', {
    template: stringValue('${1 + }'),
  }), /Expected expression/u);
  assert.throws(() => evaluate('plantimestamp()', {}, { isTerraformConsole: true }), /Terraform console/u);

  assert.equal(evaluate('slice(tolist([1, 2]), 0, 1)').value.length, 1);
  assert.throws(() => evaluate('setunion(1)'), /Expected a sequence, got number/u);
  assert.throws(() => evaluate('try(explode())', {}, {
    functions: { explode: () => { throw 'non-Error failure'; } },
  }), /non-Error failure/u);
});
