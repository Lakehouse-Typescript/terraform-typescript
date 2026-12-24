import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression, withTerraformPlanEvaluation } from '../dist/runtime/evaluator.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  numberType,
  numberValue,
  objectValue,
  stringType,
  stringValue,
  toJsonText,
  tupleValue,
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

function unknown(type, sensitive = false) {
  return unknownValue(type, sensitive);
}

test('refines unknown built-in results across path, network, and encoding functions', () => {
  const cases = [
    ['format(var.format, "value")', { format: unknown(stringType) }, stringType],
    ['formatlist(var.format, ["value"])', { format: unknown(stringType) }, { kind: 'list', elementType: stringType }],
    ['abspath(var.path)', { path: unknown(stringType) }, stringType],
    ['basename(var.path)', { path: unknown(stringType) }, stringType],
    ['dirname(var.path)', { path: unknown(stringType) }, stringType],
    ['pathexpand(var.path)', { path: unknown(stringType) }, stringType],
    ['file(var.path)', { path: unknown(stringType) }, stringType],
    ['filebase64(var.path)', { path: unknown(stringType) }, stringType],
    ['fileexists(var.path)', { path: unknown(stringType) }, boolType],
    ['filesha256(var.path)', { path: unknown(stringType) }, stringType],
    ['fileset(var.path, var.pattern)', { path: unknown(stringType), pattern: unknown(stringType) }, { kind: 'set', elementType: stringType }],
    ['log(var.value, 10)', { value: unknown(numberType) }, numberType],
    ['pow(2, var.value)', { value: unknown(numberType) }, numberType],
    ['urlencode(var.value)', { value: unknown(stringType) }, stringType],
    ['uuidv5(var.namespace, var.name)', { namespace: unknown(stringType), name: unknown(stringType) }, stringType],
    ['templatestring(var.template, {})', { template: unknown(stringType) }, stringType],
    ['templatefile(var.path, {})', { path: unknown(stringType) }, dynamicType],
    ['formatdate("YYYY", var.timestamp)', { timestamp: unknown(stringType) }, stringType],
    ['timeadd("2024-01-01T00:00:00Z", var.duration)', { duration: unknown(stringType) }, stringType],
    ['timecmp(var.left, var.right)', { left: unknown(stringType), right: unknown(stringType) }, numberType],
    ['csvdecode(var.csv)', { csv: unknown(stringType) }, dynamicType],
    ['cidrhost(var.cidr, 1)', { cidr: unknown(stringType) }, stringType],
    ['cidrsubnet(var.cidr, 1, 1)', { cidr: unknown(stringType) }, stringType],
    ['cidrnetmask(var.cidr)', { cidr: unknown(stringType) }, stringType],
    ['cidrsubnets(var.cidr, 1)', { cidr: unknown(stringType) }, { kind: 'list', elementType: stringType }],
    ['matchkeys(var.values, var.keys, var.search)', {
      values: unknown({ kind: 'list', elementType: stringType }),
      keys: unknown({ kind: 'list', elementType: numberType }),
      search: unknown({ kind: 'list', elementType: numberType }),
    }, { kind: 'list', elementType: stringType }],
    ['transpose(var.matrix)', {
      matrix: unknown({ kind: 'map', elementType: { kind: 'list', elementType: stringType } }),
    }, { kind: 'map', elementType: { kind: 'list', elementType: stringType } }],
    ['base64decode(var.value)', { value: unknown(stringType) }, stringType],
    ['textdecodebase64(var.value, "UTF-8")', { value: unknown(stringType) }, stringType],
    ['yamlencode(var.value)', { value: unknown(dynamicType) }, stringType],
    ['rsadecrypt(var.ciphertext, var.key)', {
      ciphertext: unknown(stringType), key: unknown(stringType),
    }, stringType],
    ['yamldecode(var.value)', { value: unknown(stringType) }, dynamicType],
  ];

  for (const [source, variables, expectedType] of cases) {
    const result = evaluate(source, variables);
    assert.equal(result.state, 'unknown', source);
    assert.deepEqual(result.type, expectedType, source);
  }
});

test('preserves type and mark details while refining unknown collection results', async () => {
  const objectType = {
    kind: 'object',
    attributes: new Map([['alpha', stringType], ['beta', numberType]]),
  };
  const cases = [
    ['alltrue(var.values)', { values: unknown({ kind: 'tuple', elements: [] }) }, true, boolType],
    ['alltrue(var.values)', { values: unknown(dynamicType) }, undefined, boolType],
    ['anytrue(var.values)', { values: unknown({ kind: 'list', elementType: stringType }) }, undefined, boolType],
    ['length(var.values)', { values: unknown({ kind: 'tuple', elements: [stringType, numberType] }) }, 2, numberType],
    ['length(var.values)', { values: unknown(objectType) }, 2, numberType],
    ['length(var.values)', { values: unknown({ kind: 'map', elementType: stringType }) }, undefined, numberType],
    ['keys(var.values)', { values: unknown(objectType) }, ['alpha', 'beta'], { kind: 'tuple', elements: [stringType, stringType] }],
    ['keys(var.values)', { values: unknown({ kind: 'map', elementType: stringType }) }, undefined, { kind: 'list', elementType: stringType }],
    ['values(var.values)', { values: unknown(objectType) }, undefined, { kind: 'tuple', elements: [stringType, numberType] }],
    ['values(var.values)', { values: unknown({ kind: 'map', elementType: numberType }) }, undefined, { kind: 'list', elementType: numberType }],
    ['lookup(var.values, var.key, "fallback")', {
      values: unknown({ kind: 'map', elementType: stringType }), key: unknown(stringType),
    }, undefined, stringType],
    ['lookup(var.values, var.key, "fallback")', {
      values: unknown(objectType), key: unknown(stringType),
    }, undefined, stringType],
    ['index(var.values, "x")', { values: unknown({ kind: 'list', elementType: stringType }) }, undefined, numberType],
    ['parseint(var.value, 10)', { value: unknown(stringType) }, undefined, numberType],
    ['signum(var.value)', { value: unknown(numberType) }, undefined, numberType],
    ['sum(var.values)', { values: unknown({ kind: 'list', elementType: numberType }) }, undefined, numberType],
    ['chunklist(var.values, 2)', { values: unknown({ kind: 'list', elementType: stringType }) }, undefined,
      { kind: 'list', elementType: { kind: 'list', elementType: stringType } }],
    ['slice(var.values, 0, 1)', { values: unknown({ kind: 'tuple', elements: [stringType, stringType] }) }, undefined,
      { kind: 'list', elementType: stringType }],
    ['coalescelist(var.values, ["fallback"])', { values: unknown({ kind: 'list', elementType: stringType }) }, undefined, dynamicType],
    ['tolist(var.values)', { values: unknown({ kind: 'tuple', elements: [stringType] }) }, undefined,
      { kind: 'list', elementType: stringType }],
    ['toset(var.values)', { values: unknown({ kind: 'list', elementType: stringType }) }, undefined,
      { kind: 'set', elementType: stringType }],
    ['tomap(var.values)', { values: unknown(objectType) }, undefined, { kind: 'map', elementType: stringType }],
    ['setunion(var.left, var.right)', {
      left: unknown({ kind: 'set', elementType: stringType }),
      right: unknown({ kind: 'set', elementType: stringType }),
    }, undefined, { kind: 'set', elementType: stringType }],
    ['one(var.values)', { values: unknown({ kind: 'tuple', elements: [] }) }, undefined, { kind: 'null' }],
    ['one(var.values)', { values: unknown({ kind: 'tuple', elements: [numberType] }) }, undefined, numberType],
    ['element(var.values, var.index)', {
      values: unknown({ kind: 'tuple', elements: [numberType, numberType] }), index: unknown(numberType),
    }, undefined, numberType],
  ];

  for (const [source, variables, knownValue, expectedType] of cases) {
    const result = evaluate(source, variables);
    assert.deepEqual(result.type, expectedType, source);
    if (knownValue !== undefined) {
      assert.equal(result.state, 'known', source);
      const actualValue = Array.isArray(result.value)
        ? result.value.map((item) => item.type.kind === 'string' ? item.value : toJsonText(item))
        : typeof result.value === 'object' && result.value !== null && 'numerator' in result.value
          ? toJsonText(result) : result.value;
      if (Array.isArray(knownValue)) assert.deepEqual(actualValue, knownValue, source);
      else assert.equal(actualValue, typeof knownValue === 'number' ? String(knownValue) : knownValue, source);
    }
  }

  const marked = evaluate('sensitive(var.value)', { value: unknown(stringType) });
  assert.equal(marked.state, 'unknown');
  assert.equal(marked.sensitive, true);
  assert.equal(evaluate('issensitive(sensitive(var.value))', { value: unknown(stringType) }).value, true);

  const ephemeral = unknownValue(stringType);
  ephemeral.ephemeral = true;
  assert.equal(evaluate('ephemeralasnull(var.value)', { value: ephemeral }).ephemeral, undefined);

  const deferred = await withTerraformPlanEvaluation(async () => evaluate('plantimestamp()'));
  assert.equal(deferred.state, 'known');
  assert.deepEqual(deferred.type, stringType);
});

test('reports invalid unknown-argument types and arities with function-specific diagnostics', () => {
  const object = unknown({ kind: 'object', attributes: new Map() });
  const cases = [
    ['abspath(var.value)', { value: object }, /requires a string argument/],
    ['file(var.value)', { value: object }, /requires a string path argument/],
    ['fileset(".", var.value)', { value: object }, /requires string path and pattern/],
    ['uuidv5(var.value, "name")', { value: object }, /requires string namespace and name/],
    ['templatestring(var.template, var.variables)', {
      template: unknown(stringType), variables: unknown(stringType),
    }, /requires an object for its vars/],
    ['templatefile("template.tftpl", var.variables)', { variables: unknown(stringType) }, /requires an object for its vars/],
    ['formatdate(var.format, "2024-01-01T00:00:00Z")', { format: object }, /requires string arguments/],
    ['cidrhost(var.cidr)', { cidr: unknown(stringType) }, /requires exactly 2 arguments/],
    ['matchkeys(var.values, [], [])', { values: unknown(stringType) }, /requires lists for all arguments/],
    ['transpose(var.values)', { values: unknown(stringType) }, /requires a map of lists/],
    ['sum(var.values)', { values: unknown({ kind: 'list', elementType: boolType }) }, /contain only numbers/],
    ['tomap(var.values)', { values: unknown({ kind: 'tuple', elements: [] }) }, /requires a map or object/],
    ['element(var.values, 0)', { values: unknown({ kind: 'set', elementType: numberType }) }, /requires a list or tuple/],
    ['timestamp(var.value)', { value: unknown(stringType) }, /requires exactly zero arguments/],
  ];

  for (const [source, variables, message] of cases) {
    assert.throws(() => evaluate(source, variables), message, source);
  }
});

test('validates collection builtin arity before refining unknown arguments', () => {
  const cases = [
    ['length("x", var.extra)', 'length'],
    ['keys({ value = 1 }, var.extra)', 'keys'],
    ['values({ value = 1 }, var.extra)', 'values'],
    ['one([1], var.extra)', 'one'],
  ];

  for (const [source, name] of cases) {
    assert.throws(
      () => evaluate(source, { extra: unknown(stringType) }),
      new RegExp(`Function ${name} requires exactly one argument\\.`),
      source,
    );
  }
});

test('covers unknown formats and non-collection function fallbacks', () => {
  const fallback = evaluate('reverse(var.value)', { value: unknown({ kind: 'list', elementType: stringType }) });
  assert.equal(fallback.state, 'unknown');
  assert.deepEqual(fallback.type, dynamicType);

  const unknownRegexPattern = evaluate('regex(var.pattern, "value")', { pattern: unknown(stringType) });
  assert.equal(unknownRegexPattern.state, 'unknown');
  assert.deepEqual(unknownRegexPattern.type, dynamicType);

  assert.throws(() => evaluate('regex("[", var.value)', { value: unknown(stringType) }), /Invalid regular expression/);
  assert.throws(() => evaluate('coalescelist([])'), /has no non-null arguments/);
  assert.throws(() => evaluate('alltrue(var.values)', { values: unknown({ kind: 'list', elementType: numberType }) }), /requires a collection of bools or strings/);
  assert.throws(() => evaluate('setproduct(var.values, ["x"])', { values: unknown(stringType) }), /requires a set, list, or tuple/);
});

test('defers setproduct type inference for dynamic inputs', () => {
  const dynamic = evaluate('setproduct(var.values, ["x"])', { values: unknown(dynamicType, true) });
  assert.equal(dynamic.state, 'unknown');
  assert.deepEqual(dynamic.type, dynamicType);
  assert.equal(dynamic.sensitive, true);

  const knownSet = evaluate('setproduct(var.values, toset(["x"]))', { values: unknown(dynamicType) });
  assert.equal(knownSet.state, 'unknown');
  assert.equal(knownSet.type.kind, 'set');
  assert.throws(() => evaluate('setproduct(var.values, 1)', { values: unknown(dynamicType) }), /requires a set, list, or tuple/);
});

test('covers remaining unknown function type and validation branches', () => {
  const invalidObject = unknown({ kind: 'object', attributes: new Map() });
  assert.throws(() => evaluate('pow(null, var.exponent)', { exponent: unknown(numberType) }), /does not accept null numeric arguments/);
  assert.throws(() => evaluate('nonsensitive(var.value, "extra")', { value: unknown(stringType) }), /requires exactly one argument/);
  assert.throws(() => evaluate('issensitive(var.value, "extra")', { value: unknown(stringType) }), /requires exactly one argument/);
  assert.throws(() => evaluate('ephemeralasnull(var.value, "extra")', { value: unknown(stringType) }), /requires exactly one argument/);
  assert.throws(() => evaluate('signum(var.value)', { value: invalidObject }), /requires a number/);
  assert.throws(() => evaluate('textdecodebase64(var.value, {})', { value: unknown(stringType) }), /requires string arguments/);
  assert.throws(() => evaluate('textencodebase64(var.value, {})', { value: unknown(stringType) }), /requires string arguments/);
  assert.throws(() => evaluate('index(var.value, "x")', { value: invalidObject }), /requires a list or tuple/);
  assert.throws(() => evaluate('chunklist(var.value, 2)', { value: invalidObject }), /requires a list/);
  assert.throws(() => evaluate('slice(var.value, 0, 1)', { value: invalidObject }), /requires a list/);
  assert.throws(() => evaluate('element(var.value, 0)', {
    value: unknown({ kind: 'tuple', elements: [] }),
  }), /collection must not be empty/);

  assert.deepEqual(evaluate('regexall("a", var.source)', { source: unknown(stringType) }).type,
    { kind: 'list', elementType: stringType });
  assert.deepEqual(evaluate('chunklist(var.value, 2)', { value: unknown(dynamicType) }).type,
    { kind: 'list', elementType: dynamicType });
  assert.deepEqual(evaluate('slice(var.value, 0, 1)', { value: unknown(dynamicType) }).type,
    { kind: 'list', elementType: dynamicType });
  assert.deepEqual(evaluate('index(var.value, "x")', { value: unknown(dynamicType) }).type, numberType);
  assert.deepEqual(evaluate('lookup(var.value, "missing")', { value: unknown(dynamicType) }).type, dynamicType);
  assert.deepEqual(evaluate('keys(var.value)', { value: unknown(numberType) }).type,
    { kind: 'list', elementType: stringType });
  assert.deepEqual(evaluate('values(var.value)', { value: unknown(numberType) }).type,
    { kind: 'list', elementType: dynamicType });
  assert.deepEqual(evaluate('tolist(var.value)', { value: unknown(dynamicType) }).type,
    { kind: 'list', elementType: dynamicType });
  assert.deepEqual(evaluate('toset(var.value)', { value: unknown(dynamicType) }).type,
    { kind: 'set', elementType: dynamicType });
  assert.deepEqual(evaluate('tomap(var.value)', { value: unknown(dynamicType) }).type,
    { kind: 'map', elementType: dynamicType });
  assert.equal(evaluate('sum(var.value)', { value: unknown(dynamicType) }).type.kind, 'number');
  assert.equal(evaluate('setintersection(var.value, ["x"])', { value: unknown(stringType) }).type.kind, 'set');
  assert.equal(evaluate('setsubtract(var.left, var.right)', {
    left: unknown({ kind: 'list', elementType: stringType }),
    right: unknown({ kind: 'list', elementType: stringType }),
  }).type.kind, 'set');
});

test('covers built-in collection and scalar results left open by ordinary expression tests', () => {
  assert.equal(evaluate('ceil(var.value)', { value: unknown(numberType) }).state, 'unknown');
  assert.equal(evaluate('floor(var.value)', { value: unknown(numberType) }).state, 'unknown');
  assert.equal(evaluate('cidrhost("10.0.0.0/24", var.host)', { host: unknown(numberType) }).state, 'unknown');
  assert.equal(evaluate('cidrnetmask(var.cidr)', { cidr: unknown(stringType) }).state, 'unknown');

  assert.equal(evaluate('coalesce(var.value, "fallback")', { value: unknown(stringType) }).state, 'unknown');
  assert.deepEqual(evaluate('concat(var.left, var.right)', {
    left: listValue([stringValue('a')]), right: listValue([stringValue('b')]),
  }).value.map((item) => item.value), ['a', 'b']);
  assert.equal(evaluate('format("%s", var.value)', { value: unknown(stringType) }).state, 'unknown');
  assert.deepEqual(evaluate('keys(var.value)', { value: mapValue(new Map([['b', stringValue('2')], ['a', stringValue('1')]])) }).value.map((item) => item.value), ['a', 'b']);
  assert.equal(toJsonText(evaluate('lookup({ answer = 42 }, "answer")')), '42');
  assert.equal(toJsonText(evaluate('max(1, 3, 2)')), '3');
  assert.equal(toJsonText(evaluate('min(1, 3, 2)')), '1');
  assert.equal(evaluate('startswith("terraform", "terra")').value, true);
  assert.equal(evaluate('strcontains("terraform", "form")').value, true);
  assert.deepEqual(evaluate('setproduct(["a", "b"], [1])').value.length, 2);
  assert.deepEqual(evaluate('setintersection(["a", "b"], ["b"])').value.map((item) => item.value), ['b']);
  assert.deepEqual(evaluate('setsubtract(["a", "b"], ["b"])').value.map((item) => item.value), ['a']);
  assert.deepEqual(evaluate('setunion(["a"], ["b"])').value.map((item) => item.value), ['a', 'b']);
  assert.equal(evaluate('slice(["a", "b"], 0, 1)').value[0].value, 'a');
  assert.equal(toJsonText(evaluate('sum([1, 2, 3])')), '6');
  assert.equal(evaluate('tolist(["a"])').type.kind, 'list');
  assert.equal(evaluate('toset(["a"])').type.kind, 'set');
  assert.equal(evaluate('trim("---x---", "-")').value, 'x');
  assert.equal(evaluate('timeadd("2024-01-01T00:00:00Z", "1h")').value, '2024-01-01T01:00:00Z');
  assert.equal(toJsonText(evaluate('timecmp("2024-01-02T00:00:00Z", "2024-01-01T00:00:00Z")')), '1');
  assert.match(evaluate('uuidv5("url", "https://example.com")').value, /^[0-9a-f-]{36}$/);
  assert.deepEqual(evaluate('values({ z = 2, a = 1 })').value.map((item) => toJsonText(item)), ['1', '2']);

  assert.throws(() => evaluate('cidrsubnets()'), /Expected 1 to/);
  assert.throws(() => evaluate('chunklist(["a"], -1)'), /chunk size must be a non-negative safe integer/);
  assert.throws(() => evaluate('coalesce("", null)'), /All arguments are null or empty strings/);
  assert.throws(() => evaluate('setunion("a")'), /Expected a sequence/);
  assert.throws(() => evaluate('sum([])'), /must not be empty/);
});

test('covers unknown collection arities and preserves coalescelist prefix results', () => {
  assert.throws(() => evaluate('plantimestamp(var.value)', { value: unknown(stringType) }), /exactly 0 arguments/u);
  assert.throws(() => evaluate('index(var.value)', { value: unknown(dynamicType) }), /exactly two arguments/u);
  assert.throws(() => evaluate('parseint(var.value)', { value: unknown(stringType) }), /exactly two arguments/u);
  assert.throws(() => evaluate('element(var.value)', { value: unknown(dynamicType) }), /exactly two arguments/u);
  assert.throws(() => evaluate('setsubtract(var.value)', {
    value: unknown({ kind: 'list', elementType: stringType }),
  }), /exactly two arguments/u);
  assert.deepEqual(evaluate('tomap(var.value)', {
    value: unknown({ kind: 'map', elementType: stringType }),
  }).type, { kind: 'map', elementType: stringType });
  assert.equal(evaluate('lookup(1, "key", var.fallback)', {
    fallback: unknown(stringType),
  }).state, 'unknown');
  assert.deepEqual(evaluate('coalescelist(["known"], var.fallback)', {
    fallback: unknown({ kind: 'list', elementType: stringType }),
  }).value.map((item) => item.value), ['known']);
});

test('formats list values with multiple lists, unknown elements, and sensitive marks', () => {
  const list = (items) => listValue(items);
  const result = evaluate('formatlist("%s:%d", var.left, var.right)', {
    left: list([stringValue('a'), stringValue('b')]),
    right: list([numberValue(1n), numberValue(2n)]),
  });
  assert.deepEqual(result.value.map((item) => item.value), ['a:1', 'b:2']);

  const sensitive = stringValue('secret', true);
  const marked = evaluate('formatlist("%s", [var.value])', { value: sensitive });
  assert.equal(marked.sensitive, true);

  const unknownList = evaluate('formatlist("%s", var.items)', {
    items: unknown({ kind: 'list', elementType: stringType }),
  });
  assert.equal(unknownList.state, 'unknown');

  assert.throws(() => evaluate('formatlist("%s", ["a"], ["b", "c"])'), /inconsistent with argument 1/);
});
