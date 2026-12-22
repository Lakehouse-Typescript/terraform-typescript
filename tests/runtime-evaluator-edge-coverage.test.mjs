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

function evaluate(source, variables = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, {
    scope: { var: objectValue(new Map(Object.entries(variables))) },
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
