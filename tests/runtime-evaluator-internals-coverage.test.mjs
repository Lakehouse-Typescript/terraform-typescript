import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import {
  boolType,
  booleanValue,
  dynamicType,
  listValue,
  mapValue,
  nullValue,
  numberValue,
  numberType,
  objectValue,
  setValue,
  stringType,
  stringValue,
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

test('evaluates convert and timestamp paths and preserves conversion diagnostics', () => {
  assert.equal(evaluate('convert("true", bool)').value, true);
  assert.equal(evaluate('convert("4", number)').value.numerator, 4n);
  assert.throws(() => evaluate('convert("bad", number)'), /cannot be converted to number/);
  assert.throws(() => evaluate('convert("value", missing_type)'), /Unknown type constraint/);
  assert.throws(() => evaluate('convert("value")'), /requires exactly two arguments/);
  assert.throws(() => evaluate('convert(["value"]..., string)'), /requires exactly two arguments/);
  assert.match(evaluate('timestamp()').value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
});

test('covers conditional type unification across primitive and collection shapes', () => {
  assert.equal(evaluate('true ? 1 : "2"').type.kind, 'string');
  assert.equal(evaluate('true ? [1] : ["2", "3"]').type.kind, 'list');
  assert.equal(evaluate('true ? [1] : ["2"]').type.kind, 'tuple');
  assert.equal(evaluate('true ? tolist([1]) : tolist(["2"])').type.kind, 'list');
  assert.equal(evaluate('true ? toset([1]) : toset([2])').type.kind, 'set');
  assert.equal(evaluate('true ? toset([1]) : [2]').type.kind, 'set');
  assert.equal(evaluate('true ? [1] : toset([2])').type.kind, 'set');
  assert.equal(evaluate('true ? { a = 1 } : { a = "2" }').type.kind, 'object');
  assert.equal(evaluate('true ? { a = 1 } : { b = "2" }').type.kind, 'map');
  assert.equal(evaluate('true ? tomap({ a = 1 }) : tomap({ a = "2" })').type.kind, 'map');
  assert.equal(evaluate('true ? tomap({ a = 1 }) : { b = "2" }').type.kind, 'map');
  assert.throws(() => evaluate('true ? [1] : { a = "2" }'), /do not have a common type/);
  assert.equal(evaluate('true ? 1 : null').type.kind, 'number');
  assert.equal(evaluate('true ? "value" : var.value', { value: unknownValue(dynamicType) }).type.kind, 'string');
  assert.equal(evaluate('true ? tomap({ a = 1 }) : { a = 2 }').type.kind, 'map');
});

test('covers the conditional common-type matrix for unknown values', () => {
  const objectType = (entries) => ({ kind: 'object', attributes: new Map(entries) });
  const types = new Map([
    ['dynamic', dynamicType],
    ['null', { kind: 'null' }],
    ['string', stringType],
    ['number', numberType],
    ['bool', boolType],
    ['list-number', { kind: 'list', elementType: numberType }],
    ['list-string', { kind: 'list', elementType: stringType }],
    ['set-number', { kind: 'set', elementType: numberType }],
    ['tuple-number', { kind: 'tuple', elements: [numberType] }],
    ['tuple-mixed', { kind: 'tuple', elements: [stringType, boolType] }],
    ['map-number', { kind: 'map', elementType: numberType }],
    ['map-string', { kind: 'map', elementType: stringType }],
    ['object-one', objectType([['name', stringType]])],
    ['object-same', objectType([['name', numberType]])],
    ['object-different', objectType([['other', stringType]])],
    ['object-bool', objectType([['other', boolType]])],
  ]);
  const pairs = [
    ['dynamic', 'null', true], ['null', 'dynamic', true],
    ...[...types].filter(([name]) => name !== 'dynamic' && name !== 'null').flatMap(([name, type]) => [
      ['dynamic', name], [name, 'dynamic'], ['null', name], [name, 'null'],
    ].map(([left, right]) => [left, right, true])),
    ['string', 'number', true], ['number', 'string', true],
    ['string', 'bool', true], ['bool', 'string', true], ['number', 'bool', false], ['bool', 'number', false],
    ['list-number', 'list-string', true], ['list-string', 'list-number', true],
    ['list-number', 'set-number', true], ['set-number', 'list-number', true],
    ['list-number', 'tuple-number', true], ['tuple-number', 'list-number', true],
    ['list-number', 'tuple-mixed', true], ['tuple-mixed', 'list-number', true],
    ['set-number', 'tuple-number', true], ['tuple-number', 'set-number', true],
    ['tuple-number', 'tuple-mixed', true], ['tuple-mixed', 'tuple-number', true],
    ['set-number', 'tuple-mixed', false], ['tuple-mixed', 'set-number', false],
    ['map-number', 'map-string', true], ['map-string', 'map-number', true],
    ['map-number', 'object-one', true], ['object-one', 'map-number', true],
    ['object-one', 'object-same', true], ['object-same', 'object-one', true],
    ['object-one', 'object-different', true], ['object-different', 'object-one', true],
    ['object-one', 'object-bool', true], ['object-bool', 'object-one', true],
    ['object-same', 'object-bool', false], ['object-bool', 'object-same', false],
    ['string', 'list-number', false], ['list-number', 'string', false],
    ['map-number', 'list-number', false], ['list-number', 'map-number', false],
  ];

  for (const [leftName, rightName, compatible] of pairs) {
    const source = `var.condition ? var.left : var.right (${leftName}, ${rightName})`;
    const variables = {
      condition: unknownValue(boolType),
      left: unknownValue(types.get(leftName)),
      right: unknownValue(types.get(rightName)),
    };
    if (compatible) {
      assert.equal(evaluate('var.condition ? var.left : var.right', variables).state, 'unknown', source);
    } else {
      assert.throws(() => evaluate('var.condition ? var.left : var.right', variables), /do not have a common type/u, source);
    }
  }
});

test('covers common-type compatibility for uncertain index matches', () => {
  const objectType = (entries) => ({ kind: 'object', attributes: new Map(entries) });
  const cases = [
    [{ kind: 'set', elementType: numberType }, tupleValue([stringValue('x')]), true],
    [{ kind: 'tuple', elements: [stringType] }, setValue([numberValue(1n)]), true],
    [{ kind: 'map', elementType: numberType }, objectValue(new Map([['name', stringValue('x')]])), true],
    [objectType([['name', stringType]]), mapValue(new Map([['name', numberValue(1n)]])), true],
    [{ kind: 'tuple', elements: [numberType] }, tupleValue([stringValue('x'), booleanValue(false)]), true],
    [{ kind: 'map', elementType: numberType }, listValue([numberValue(1n)]), false],
    [{ kind: 'list', elementType: numberType }, mapValue(new Map([['name', numberValue(1n)]])), false],
    [{ kind: 'list', elementType: numberType }, objectValue(new Map([['name', stringValue('x')]])), false],
  ];

  for (const [itemType, sought, compatible] of cases) {
    const variables = { item: unknownValue(itemType), sought };
    if (compatible) assert.equal(evaluate('index([var.item], var.sought)', variables).state, 'unknown');
    else assert.throws(() => evaluate('index([var.item], var.sought)', variables), /not present in the list/u);
  }
});

test('normalizes matchkeys across primitive, collection, and object key types', () => {
  const cases = [
    ['matchkeys([], [], [])', 0],
    ['matchkeys(["v"], [null], ["key"])', 0],
    ['matchkeys(["v"], [1], ["1"])', 1],
    ['matchkeys(["v"], [1], [true])', 0],
    ['matchkeys(["v"], [tolist([1])], [toset([1])])', 1],
    ['matchkeys(["v"], [[1]], [[1, 2]])', 0],
    ['matchkeys(["v"], [{ a = 1 }], [{ a = "1" }])', 1],
    ['matchkeys(["v"], [{ a = 1 }], [{ b = "1" }])', 0],
    ['matchkeys(["v"], [tomap({ a = 1 })], [tomap({ b = "1" })])', 0],
    ['matchkeys(["v"], [tomap({ a = 1 })], [{ a = "1" }])', 1],
  ];
  for (const [source, length] of cases) assert.equal(evaluate(source).value.length, length, source);
});

test('covers format index, exponent, rounding, sign, and padding boundaries', () => {
  const cases = [
    ['format("%g", 1000000)', '1e+06'],
    ['format("%g", 0.00001)', '1e-05'],
    ['format("%.1e", 9.99)', '1.0e+01'],
    ['format("%#.0o", 0)', ''],
    ['format("%+08d", 12)', '+0000012'],
    ['format("%#08x", 15)', '0x00000f'],
    ['format("%[2]s %[1]s", "a", "b")', 'b a'],
    ['format("%8s", "x")', '       x'],
    ['format("%-8s", "x")', 'x       '],
    ['format("%08.2f", 1.2)', '00001.20'],
    ['format("%g", -0)', '-0'],
  ];

  for (const [source, expected] of cases) {
    assert.equal(evaluate(source).value, expected, source);
  }
});

test('covers CSV parser failures and uncertain index type unification', () => {
  const malformedCsv = [
    ['name,value\n"unterminated', /unterminated quoted field/],
    ['name,value\nabc"def,1', /bare quote in an unquoted field/],
    ['name,value\n"quoted"x,1', /unexpected character after a quoted field/],
  ];
  for (const [value, expected] of malformedCsv) {
    assert.throws(() => evaluate(`csvdecode(${JSON.stringify(value)})`), expected);
  }

  const dynamicIndex = evaluate('index([var.item], "x")', { item: unknownValue(dynamicType) });
  assert.equal(dynamicIndex.state, 'unknown');
  assert.throws(
    () => evaluate('index([var.item], "x")', {
      item: unknownValue({ kind: 'object', attributes: new Map([['name', stringType]]) }),
    }),
    /is not present in the list/,
  );
  assert.equal(evaluate('index([var.item, "x"], "x")', {
    item: unknownValue(stringType),
  }).state, 'unknown');
});

test('covers missing, unknown, and null attribute and index traversal cases', () => {
  assert.throws(() => evaluate('missing'), /undeclared value/);
  assert.throws(() => evaluate('missing.attribute'), /undeclared value/);
  assert.throws(() => evaluate('{ name = 1, name = 2 }'), /Duplicate object key/);

  const knownObject = objectValue(new Map([['name', stringValue('value')]]));
  assert.throws(() => evaluate('var.value.missing', { value: knownObject }), /does not have an attribute named/);
  assert.equal(evaluate('var.value.name', {
    value: unknownValue({ kind: 'map', elementType: stringType }),
  }).state, 'unknown');
  assert.equal(evaluate('var.value.name', { value: unknownValue(dynamicType) }).state, 'unknown');
  assert.throws(() => evaluate('var.value.name', { value: unknownValue(numberType) }), /Cannot access attribute/);
  assert.throws(() => evaluate('var.value.missing', {
    value: unknownValue({ kind: 'object', attributes: new Map([['name', stringType]]) }),
  }), /does not have an attribute named/);
  assert.throws(() => evaluate('var.value.name', { value: nullValue(stringType) }), /on a null value/);

  const values = listValue([stringValue('a'), stringValue('b')]);
  assert.equal(evaluate('var.values[var.index]', {
    values,
    index: unknownValue(numberType),
  }).state, 'unknown');
  assert.throws(() => evaluate('var.values[3]', { values }), /Invalid index/);
  assert.throws(() => evaluate('var.values[0]', {
    values: nullValue({ kind: 'list', elementType: stringType }),
  }), /Cannot index a null value/);
  assert.throws(() => evaluate('var.value["missing"]', { value: knownObject }), /Key "missing" does not exist/);

  const tuple = tupleValue([stringValue('value'), stringValue('other')]);
  assert.equal(evaluate('var.values[var.index]', {
    values: tuple,
    index: unknownValue(numberType),
  }).state, 'unknown');
  assert.equal(evaluate('var.values[var.index]', {
    values: tupleValue([]),
    index: unknownValue(numberType),
  }).type.kind, 'dynamic');
  assert.equal(evaluate('var.value[var.key]', {
    value: knownObject,
    key: unknownValue(stringType),
  }).type.kind, 'string');
  assert.equal(evaluate('var.value[var.key]', {
    value: mapValue(new Map([['name', stringValue('value')]])),
    key: unknownValue(stringType),
  }).type.kind, 'string');

  const typedTuple = unknownValue({ kind: 'tuple', elements: [stringType, numberType] });
  assert.equal(evaluate('var.values[1]', { values: typedTuple }).type.kind, 'number');
  assert.throws(() => evaluate('var.values[2]', { values: typedTuple }), /Invalid index/);
  const typedObject = unknownValue({ kind: 'object', attributes: new Map([['name', stringType]]) });
  assert.equal(evaluate('var.value["name"]', { value: typedObject }).type.kind, 'string');
  assert.throws(() => evaluate('var.value["missing"]', { value: typedObject }), /does not have an attribute named/);
});

test('covers valid CSV quoting and record validation paths', () => {
  const csv = 'name,value\r\n"a""b",first\r\n"multi\r\nline",second\r\n';
  const decoded = evaluate(`csvdecode(${JSON.stringify(csv)})`);
  assert.equal(decoded.value[0].value.get('name').value, 'a"b');
  assert.equal(decoded.value[1].value.get('name').value, 'multi\nline');
  assert.equal(evaluate('csvdecode("name,value\\nx,")').value[0].value.get('value').value, '');
  assert.throws(() => evaluate('csvdecode("")'), /missing header line/);
  assert.throws(() => evaluate('csvdecode("name,name\\nx,y")'), /duplicate column name/);
  assert.throws(() => evaluate('csvdecode("name,value\\nx")'), /1 fields; expected 2/);
});

test('covers alltrue and anytrue conversion of known, unknown, and invalid values', () => {
  for (const name of ['alltrue', 'anytrue']) {
    for (const value of [boolType, stringType, dynamicType]) {
      assert.equal(evaluate(`${name}([var.value])`, { value: unknownValue(value) }).state, 'unknown');
    }
    assert.throws(() => evaluate(`${name}([var.value])`, {
      value: unknownValue(numberType),
    }), /Expected a bool or string/);
    assert.equal(evaluate(`${name}([null])`).value, false);
    assert.equal(evaluate(`${name}(["true"])`).value, true);
    assert.equal(evaluate(`${name}(["1"])`).value, true);
    assert.equal(evaluate(`${name}(["false"])`).value, false);
    assert.equal(evaluate(`${name}(["0"])`).value, false);
    assert.throws(() => evaluate(`${name}(["maybe"])`), /Invalid bool value/);
    assert.throws(() => evaluate(`${name}([1])`), /Expected a bool or string/);
  }
});

test('covers type unification for unknown index candidates across composite types', () => {
  const objectType = (attributes) => ({ kind: 'object', attributes: new Map(attributes) });
  const knownValue = (type) => {
    if (type.kind === 'string') return stringValue('value');
    if (type.kind === 'number') return numberValue(1n);
    if (type.kind === 'bool') return booleanValue(false);
    if (type.kind === 'tuple' || type.kind === 'list' || type.kind === 'set') {
      return { type, state: 'known', value: [], sensitive: false };
    }
    return { type, state: 'known', value: new Map(), sensitive: false };
  };
  const cases = [
    [{ kind: 'null' }, stringType, true],
    [numberType, stringType, true],
    [{ kind: 'list', elementType: numberType }, { kind: 'list', elementType: stringType }, true],
    [{ kind: 'set', elementType: numberType }, { kind: 'set', elementType: stringType }, true],
    [{ kind: 'list', elementType: numberType }, { kind: 'set', elementType: stringType }, true],
    [{ kind: 'tuple', elements: [numberType] }, { kind: 'tuple', elements: [stringType] }, true],
    [{ kind: 'tuple', elements: [numberType] }, { kind: 'tuple', elements: [stringType, boolType] }, true],
    [{ kind: 'tuple', elements: [numberType] }, { kind: 'list', elementType: stringType }, true],
    [{ kind: 'tuple', elements: [numberType] }, { kind: 'set', elementType: stringType }, true],
    [objectType([['name', numberType]]), objectType([['name', stringType]]), true],
    [objectType([['name', numberType]]), objectType([['other', stringType]]), true],
    [{ kind: 'map', elementType: numberType }, { kind: 'map', elementType: stringType }, true],
    [{ kind: 'map', elementType: numberType }, objectType([['name', stringType]]), true],
    [objectType([]), objectType([]), true],
    [stringType, dynamicType, true],
    [objectType([['name', numberType]]), stringType, false],
  ];
  for (const [candidateType, soughtType, compatible] of cases) {
    const expression = 'index([var.item], var.sought)';
    const variables = {
      item: unknownValue(candidateType),
      sought: knownValue(soughtType),
    };
    if (compatible) assert.equal(evaluate(expression, variables).state, 'unknown');
    else assert.throws(() => evaluate(expression, variables), /is not present in the list/);
  }
});

test('covers variadic calls, deprecated function names, unknown unary operators, and parseint bases', () => {
  assert.equal(evaluate('max([1, 9, 3]...)').value.numerator, 9n);
  assert.throws(() => evaluate('list(1)'), /deprecated in Terraform v0\.12/);
  assert.throws(() => evaluate('map("key", 1)'), /deprecated in Terraform v0\.12/);
  assert.equal(evaluate('!var.value', { value: unknownValue(boolType) }).state, 'unknown');
  assert.equal(evaluate('-var.value', { value: unknownValue(numberType) }).state, 'unknown');
  assert.equal(evaluate('parseint("z", 36)').value.numerator, 35n);
  assert.equal(evaluate('parseint("Z", 62)').value.numerator, 61n);
  assert.equal(evaluate('parseint("-f", 16)').value.numerator, -15n);
  assert.throws(() => evaluate('parseint("", 10)'), /Cannot parse/);
  assert.throws(() => evaluate('parseint("G", 16)'), /Cannot parse/);
  assert.throws(() => evaluate('parseint("10", 1)'), /between 2 and 62/);
});

test('covers regex capture result shapes and invalid decoded UTF-8', () => {
  assert.equal(evaluate('regex("word", "a word here")').value, 'word');
  const tupleMatch = evaluate('regex("(a)(b)?", "a")');
  assert.equal(tupleMatch.type.kind, 'tuple');
  assert.equal(tupleMatch.value[1].state, 'null');
  const objectMatch = evaluate('regex("(?P<name>a)(?P<optional>b)?", "a")');
  assert.equal(objectMatch.type.kind, 'object');
  assert.equal(objectMatch.value.get('optional').state, 'null');
  const allMatches = evaluate('regexall("(?P<letter>a)", "aba")');
  assert.equal(allMatches.value.length, 2);
  assert.equal(allMatches.value[1].value.get('letter').value, 'a');
  assert.equal(evaluate('regex("(a)(b)?", var.value)', {
    value: unknownValue(stringType),
  }).type.kind, 'tuple');
  assert.equal(evaluate('regex("(?P<name>a)", var.value)', {
    value: unknownValue(stringType),
  }).type.kind, 'object');
  assert.throws(() => evaluate('regex("b", "a")'), /did not match/);
  assert.throws(() => evaluate('regex("(?P<name>a)(b)", "ab")'), /cannot mix named and unnamed/);
  assert.throws(() => evaluate('base64decode("/w==")'), /not valid UTF-8/);
});

test('covers logical unknowns, transpose errors, regex modes, UUID normalization, and Unicode casing', () => {
  assert.equal(evaluate('var.left && var.right', {
    left: unknownValue(boolType),
    right: unknownValue(boolType),
  }).state, 'unknown');
  assert.equal(evaluate('var.left || false', { left: unknownValue(boolType) }).state, 'unknown');
  assert.equal(evaluate('var.left + 1', { left: unknownValue(numberType) }).state, 'unknown');
  assert.equal(evaluate('var.left == 1', { left: unknownValue(numberType) }).state, 'unknown');
  assert.throws(() => evaluate('transpose("x")'), /requires a map of lists/);
  assert.throws(() => evaluate('transpose({ a = null })'), /null list/);
  assert.throws(() => evaluate('transpose({ a = [null] })'), /null strings/);
  assert.equal(evaluate('regex("(?i)foo", "FOO")').value, 'FOO');
  assert.equal(evaluate('regex("(?m)^foo$", "x\\nfoo\\ny")').value, 'foo');
  assert.equal(evaluate('regex("(?s)a.b", "a\\nb")').value, 'a\nb');
  assert.deepEqual(evaluate('regexall("", "😀")').value.map((item) => item.value), ['', '']);
  assert.match(evaluate('uuidv5("{6ba7b810-9dad-11d1-80b4-00c04fd430c8}", "name")').value, /^[0-9a-f-]{36}$/);
  assert.equal(evaluate('title("ǳ")').value, 'ǲ');
  assert.equal(evaluate('title("ᾀ")').value, 'ᾈ');
  assert.equal(evaluate('title("ῳ")').value, 'ῼ');
  assert.equal(evaluate('title("ßname")').value, 'ßname');
  assert.throws(() => evaluate('matchkeys(["v"], [{ a = 1 }], ["x"])'), /same type/);
  assert.throws(() => evaluate('setproduct(range(317), range(316))'), /exceeds 100000 elements/);
  assert.equal(evaluate(`regex(${JSON.stringify('foo\\z')}, "foo")`).value, 'foo');
  assert.throws(() => evaluate('uuidv5("not-a-uuid", "name")'), /invalid UUID format/);
});

test('covers nested templates, unknown result types, and collection output shapes', () => {
  assert.equal(evaluate('contains(var.items, "x")', {
    items: unknownValue({ kind: 'list', elementType: stringType }),
  }).type.kind, 'bool');
  assert.equal(evaluate('tobool(var.value)', { value: unknownValue(stringType) }).type.kind, 'bool');

  const nestedTemplate = evaluate('templatestring(var.templates.source, var.values)', {
    templates: objectValue(new Map([['source', stringValue('hello ${name}')]])),
    values: objectValue(new Map([['name', stringValue('Ada')]])),
  });
  assert.equal(nestedTemplate.value, 'hello Ada');

  const nestedUnknownTemplate = evaluate('templatestring(var.template, var.values)', {
    template: stringValue('%{ for item in items }${item}%{ endfor }'),
    values: objectValue(new Map([['items', listValue([unknownValue(stringType)])]])),
  });
  assert.equal(nestedUnknownTemplate.state, 'unknown');

  assert.throws(() => evaluate('templatestring(var.template, var.values)', {
    template: stringValue('${1 +}'),
    values: objectValue(new Map()),
  }), /Expected expression/u);

  assert.equal(evaluate('setproduct([1, 2], ["x"])').type.kind, 'list');
  assert.equal(evaluate('setproduct(toset([1]), toset(["x"]))').type.kind, 'set');
  assert.equal(evaluate('keys(tomap({ a = 1 }))').type.kind, 'list');
  assert.equal(evaluate('keys({ a = 1 })').type.kind, 'tuple');
  assert.equal(evaluate('values(tomap({ a = 1 }))').type.kind, 'list');
  assert.equal(evaluate('values({ a = 1 })').type.kind, 'tuple');
  assert.equal(evaluate('tomap(tomap({ a = 1 }))').type.kind, 'map');
  assert.equal(evaluate('index([1, 2], 2)').value.numerator, 1n);
});

test('covers quoted CSV newlines and format and integer fallbacks', () => {
  const decoded = evaluate('csvdecode("name,note\\nAda,\\"first\\nsecond\\"\\n")');
  assert.equal(decoded.value[0].value.get('note').value, 'first\nsecond');

  assert.equal(evaluate('format("%.s", "abc")').value, 'abc');
  assert.equal(evaluate('format("%v", -1000000)').value, '-1e+06');
  assert.equal(evaluate('format("%g", -0.0000123)').value, '-1.23e-05');

  assert.throws(() => evaluate('parseint("é", 36)'), /Cannot parse/u);

  const sensitivePathResult = evaluate('fileset(sensitive("terraform-ts-missing-directory"), "*.tf")');
  assert.equal(sensitivePathResult.type.kind, 'set');
});

test('preserves failed try diagnostics and redacts sensitive filesystem arguments', () => {
  const parsed = parseHclExpression('try(fail(), fail())');
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.expression);
  assert.throws(() => evaluateExpression(parsed.expression, {
    functions: { fail() { throw 'opaque failure'; } },
  }), /opaque failure/u);

  const missingDirectory = 'terraform-ts-sensitive-missing-directory';
  assert.throws(() => evaluate(`fileset(sensitive(${JSON.stringify(missingDirectory)}), "[")`), (error) => {
    assert.match(error.message, /sensitive value/u);
    assert.equal(error.message.includes(missingDirectory), false);
    return true;
  });
});

test('covers splats over null, unknown, empty, and structured collections', () => {
  assert.throws(() => evaluate('var.value[*].name', {
    value: {
      type: { kind: 'list', elementType: dynamicType },
      state: 'null',
      sensitive: false,
    },
  }), /Cannot splat a null collection/);
  assert.equal(evaluate('var.value[*].name', { value: nullValue() }).type.kind, 'tuple');

  const dynamicSplat = evaluate('var.value[*].name', { value: unknownValue(dynamicType) });
  assert.equal(dynamicSplat.state, 'unknown');
  const tupleSplat = evaluate('var.value[*].name', {
    value: unknownValue({ kind: 'tuple', elements: [{ kind: 'object', attributes: new Map([['name', stringType]]) }] }),
  });
  assert.equal(tupleSplat.type.kind, 'tuple');
  const listSplat = evaluate('var.value[*].name', {
    value: unknownValue({ kind: 'list', elementType: { kind: 'object', attributes: new Map([['name', stringType]]) } }),
  });
  assert.deepEqual(listSplat.type, { kind: 'list', elementType: stringType });
  const scalarSplat = evaluate('var.value[*]', { value: unknownValue(numberType) });
  assert.equal(scalarSplat.type.kind, 'tuple');

  const emptySplat = evaluate('var.value[*].name', {
    value: {
      type: { kind: 'list', elementType: { kind: 'object', attributes: new Map([['name', stringType]]) } },
      state: 'known',
      value: [],
      sensitive: false,
    },
  });
  assert.deepEqual(emptySplat.type, { kind: 'list', elementType: stringType });
  const structuredSplat = evaluate('var.value[*].name', {
    value: tupleValue([objectValue(new Map([['name', stringValue('first')]]))]),
  });
  assert.equal(structuredSplat.value[0].value, 'first');
  const mapSplat = evaluate('var.value[*]', {
    value: mapValue(new Map([['first', stringValue('value')]])),
  });
  assert.equal(mapSplat.type.kind, 'tuple');
});
