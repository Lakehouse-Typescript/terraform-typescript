import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';
import { listValue, objectValue, stringType, toJsonText, unknownValue } from '../dist/runtime/value.js';

function evaluate(source, context = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, context);
}

test('formats each supported value type and numeric representation', () => {
  const cases = [
    ['format("%%")', '%'],
    ['format("%[2]s-%[1]s", "first", "second")', 'second-first'],
    ['format("%#v", { b = 2, a = "x" })', '{"a":"x","b":2}'],
    ['format("%v", null)', 'null'],
    ['format("%5s", "x")', '    x'],
    ['format("%-5s", "x")', 'x    '],
    ['format("%05s", "x")', '0000x'],
    ['format("%t", true)', 'true'],
    ['format("%b", 10)', '1010'],
    ['format("%d", 10)', '10'],
    ['format("%o", 10)', '12'],
    ['format("%x", 255)', 'ff'],
    ['format("%X", 255)', 'FF'],
    ['format("%#o", 10)', '012'],
    ['format("%05d", 12)', '00012'],
    ['format("%0d", 4)', '4'],
    ['format("%-5d", 12)', '12   '],
    ['format("%+05d", 12)', '+0012'],
    ['format("% 5d", 4)', '    4'],
    ['format("%d", -12)', '-12'],
    ['format("%#b", 10)', '0b1010'],
    ['format("%.0d", 0)', ''],
    ['format("%#x", 255)', '0xff'],
    ['format("%#X", 255)', '0XFF'],
    ['format("%.2f", 1.235)', '1.23'],
    ['format("%.f", 1.6)', '2'],
    ['format("%+f", 1.5)', '+1.500000'],
    ['format("% f", 1.5)', ' 1.500000'],
    ['format("%+08.2f", 1.5)', '+0001.50'],
    ['format("%e", 1234.5)', '1.234500e+03'],
    ['format("%E", 1234.5)', '1.234500E+03'],
    ['format("%g", 0.00001)', '1e-05'],
    ['format("%g", 0.05)', '0.05'],
    ['format("%g", 0.0001)', '0.0001'],
    ['format("%+g", -0.000001)', '-1e-06'],
    ['format("%.2g", 0)', '0'],
    ['format("%.2g", 9.999)', '10'],
    ['format("%.2e", 9.999)', '1.00e+01'],
    ['format("%v", 0)', '0'],
    ['format("%.3g", 1234.5)', '1.23e+03'],
    ['format("%G", 12.3)', '12.3'],
    ['format("%.4G", 12345.67)', '1.235E+04'],
    ['format("%v", 0.0000001)', '1e-07'],
    ['format("%v", 10000000)', '1e+07'],
    ['format("%q", "a\\n")', '"a\\n"'],
    ['format("%3.2s", "😀abc")', ' 😀a'],
    ['format("%+ f", 1 / 0)', ' Inf'],
    ['format("%f", -1 / 0)', '-Inf'],
    ['format("%f", -0)', '-0.000000'],
    ['format("%#v", "<>&\\u2028\\u2029")', '"\\u003c\\u003e\\u0026\\u2028\\u2029"'],
  ];

  for (const [source, expected] of cases) {
    assert.equal(evaluate(source).value, expected, source);
  }
});

test('reports malformed formats, arity errors, unsupported verbs and value errors', () => {
  const cases = [
    ['format("%")', /invalid format string/],
    ['format("%[0]s", "x")', /invalid format string/],
    ['format("%[x]s", "x")', /invalid format string/],
    ['format("%100001s", "x")', /format width must be no greater than 100000/],
    ['format("%1.100001s", "x")', /format precision must be no greater than 100000/],
    ['format("%[100001]s", "x")', /format argument index must be no greater than 100000/],
    ['format("%s")', /not enough arguments/],
    ['format("%s", "one", "two")', /too many arguments/],
    ['format("plain", "extra")', /too many arguments; no verbs in format string/],
    ['format("%c", "x")', /unsupported format verb/],
    ['format("%d", 1.5)', /an integer is required/],
    ['format("%s", null)', /null value cannot be formatted/],
    ['format("%d", null)', /null value cannot be formatted/],
    ['format("%#v", 1 / 0)', /Cannot encode infinity as JSON/],
  ];

  for (const [source, message] of cases) {
    assert.throws(() => evaluate(source), message, source);
  }
});

test('formats lists with scalar and collection arguments and preserves unknown elements', () => {
  assert.deepEqual(JSON.parse(toJsonText(evaluate('formatlist("%s-%s", ["a", "b"], "x")'))), ['a-x', 'b-x']);
  assert.deepEqual(JSON.parse(toJsonText(evaluate('formatlist("%s", [])'))), []);
  assert.deepEqual(JSON.parse(toJsonText(evaluate('formatlist("%s", "single")'))), ['single']);
  assert.throws(() => evaluate('formatlist("%s", ["a"], ["b", "c"])'), /inconsistent with argument 1/);

  const unknownItems = listValue([unknownValue(stringType)]);
  const result = evaluate('formatlist("%s", var.items)', {
    scope: { var: objectValue(new Map([['items', unknownItems]])) },
  });
  assert.equal(result.type.kind, 'list');
  assert.equal(result.type.elementType.kind, 'string');
  assert.equal(result.value[0].state, 'unknown');
});

test('formats nested collections, large exponents, and values wider than their requested padding', () => {
  assert.equal(evaluate('format("%#v", [1, true, "x"])').value, '[1,true,"x"]');
  assert.equal(evaluate('format("%v", { b = 2, a = 1 })').value, '{"a":1,"b":2}');
  assert.equal(evaluate('format("%2s", "long")').value, 'long');
  assert.equal(evaluate('format("%.0e", 1e300)').value, '1e+300');
  assert.equal(evaluate('format("%.0e", 1e-300)').value, '1e-300');
  assert.equal(evaluate('format("%d", "12")').value, '12');
});
