import assert from 'node:assert/strict';
import { constants, createHash, generateKeyPairSync, publicEncrypt } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { evaluateExpression, withTerraformPlanEvaluation } from '../dist/runtime/evaluator.js';
import { objectValue, stringValue, toJsonText, unknownValue, stringType } from '../dist/runtime/value.js';

function evaluate(source, context = {}) {
  const parsed = parseHclExpression(source);
  assert.deepEqual(parsed.diagnostics, [], source);
  assert.ok(parsed.expression, source);
  return evaluateExpression(parsed.expression, context);
}

function evaluateJson(source, context = {}) {
  return JSON.parse(toJsonText(evaluate(source, context)));
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-evaluator-builtins-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'nested'));
  writeFileSync(join(directory, 'input.txt'), 'café\n');
  writeFileSync(join(directory, 'nested', 'other.txt'), 'second');
  writeFileSync(join(directory, 'binary'), Buffer.from([0xff, 0x00, 0xfe]));
  writeFileSync(join(directory, 'greeting.tftpl'), 'Hello, ${name}!');
  return directory;
}

function hclString(value) {
  return JSON.stringify(value);
}

test('encodes and decodes text, compressed data and hashes', () => {
  assert.equal(evaluate('base64decode(base64encode("é 😀"))').value, 'é 😀');
  assert.equal(evaluate('textdecodebase64(textencodebase64("café", "UTF-16LE"), "UTF-16LE")').value, 'café');
  assert.equal(evaluate('base64decode("SGVsbG8=\\n")').value, 'Hello');
  assert.throws(() => evaluate('base64decode("SGVsbG8")'), /Invalid Base64 string/);
  assert.throws(() => evaluate('textencodebase64("😀", "ISO-8859-1")'), /cannot be represented/);
  assert.throws(() => evaluate('textdecodebase64("/w==", "UTF-8")'), /not defined for UTF-8/);
  assert.throws(() => evaluate('textencodebase64("x", "not-an-encoding")'), /not a supported IANA encoding/);

  const normalized = 'é';
  for (const [name, algorithm, encoding] of [
    ['md5', 'md5', 'hex'], ['sha1', 'sha1', 'hex'], ['sha256', 'sha256', 'hex'],
    ['sha512', 'sha512', 'hex'], ['base64sha256', 'sha256', 'base64'], ['base64sha512', 'sha512', 'base64'],
  ]) {
    assert.equal(evaluate(`${name}("é")`).value,
      createHash(algorithm).update(normalized).digest(encoding), name);
  }

  const compressed = evaluate('base64gzip("hello")').value;
  assert.equal(gunzipSync(Buffer.from(compressed, 'base64')).toString('utf8'), 'hello');
  assert.equal(evaluate('base64decode(value)', { scope: { value: unknownValue(stringType) } }).state, 'unknown');
});

test('decrypts RSA ciphertext and reports key and plaintext failures', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const encrypt = (value) => publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(value),
  ).toString('base64');

  assert.equal(evaluate(`rsadecrypt(${hclString(encrypt('hello'))}, ${hclString(privateKey)})`).value, 'hello');
  assert.throws(() => evaluate('rsadecrypt("bad!", "not a private key")'), /cipher text must be base64-encoded/);
  assert.throws(() => evaluate(`rsadecrypt(${hclString(encrypt('hello'))}, ${hclString(publicKey)})`), /unsupported key format/);
  assert.throws(() => evaluate(`rsadecrypt(${hclString(encrypt(Buffer.from([0xff])))}, ${hclString(privateKey)})`), /not valid UTF-8/);
});

test('evaluates path, text, collection and JSON built-ins', () => {
  assert.equal(evaluate('chomp("line\\r\\n\\n")').value, 'line');
  assert.equal(evaluate('indent(2, "a\\nb")').value, 'a\n  b');
  assert.equal(evaluate('strrev("a👨‍👩")').value, '👨‍👩a');
  assert.equal(evaluate('trimspace("  text\\n")').value, 'text');
  assert.equal(evaluate('trimprefix("terraform", "terra")').value, 'form');
  assert.equal(evaluate('trimsuffix("terraform", "form")').value, 'terra');
  assert.equal(evaluate('urlencode("a b/!*")').value, 'a+b%2F%21%2A');
  assert.deepEqual(evaluateJson('matchkeys(["a", "b", "c"], [1, 2, 3], [2, 3])'), ['b', 'c']);
  assert.deepEqual(evaluateJson('transpose({ east = ["a", "b"], west = ["a"] })'), { a: ['east', 'west'], b: ['east'] });
  assert.deepEqual(evaluateJson('zipmap(["a", "b", "a"], [1, 2, 3])'), { a: 3, b: 2 });
  assert.deepEqual(evaluateJson('csvdecode("name,value\\nalice,1\\nbob,2")'), [
    { name: 'alice', value: '1' }, { name: 'bob', value: '2' },
  ]);
  assert.deepEqual(evaluateJson(`jsondecode(${hclString('{"a":[1,true,null],"b":"x"}')})`), { a: [1, true, null], b: 'x' });
  assert.throws(() => evaluate('indent(-1, "x")'), /non-negative safe integer/);
  assert.throws(() => evaluate('matchkeys(["a"], [1, 2], [1])'), /length of keys and values/);
  assert.throws(() => evaluate('transpose({ a = "not a list" })'), /map of lists of strings/);
  assert.throws(() => evaluate('zipmap(["a"], [])'), /same length/);
  assert.throws(() => evaluate('csvdecode("name,name\\na,b")'), /duplicate column name/);
  assert.throws(() => evaluate('jsondecode("not json")'), /JSON value/);
});

test('uses explicit plan timestamps and rejects console access', () => {
  assert.equal(evaluate('plantimestamp()', { planTimestamp: '2024-02-03T04:05:06Z' }).value, '2024-02-03T04:05:06Z');
  assert.throws(() => evaluate('plantimestamp()', { isTerraformConsole: true }), /not available in the Terraform console/);
  assert.throws(() => evaluate('plantimestamp()', { planTimestamp: 'yesterday' }), /RFC3339 timestamp/);
  assert.equal(evaluate('plantimestamp()', { planTimestamp: '2024-02-03T04:05:06Z' }).sensitive, false);
});

test('evaluates path, predicate and impure built-ins', async () => {
  assert.equal(evaluate('abspath("./folder/../file.txt")').value, resolve('file.txt').split(sep).join('/'));
  assert.equal(evaluate('basename("/tmp/terraform/file.txt")').value, 'file.txt');
  assert.equal(evaluate('dirname("/tmp/terraform/file.txt")').value, '/tmp/terraform');
  assert.equal(evaluate('pathexpand("~")').value, homedir());
  assert.equal(evaluate('contains([1, 2], 2)').value, true);
  assert.equal(evaluate('contains([1], null)').state, 'unknown');
  assert.equal(evaluate('endswith("terraform", "form")').value, true);
  assert.match(evaluate('uuid()').value, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.match(evaluate('bcrypt("fixture", 4)').value, /^\$2[aby]\$04\$/);
  assert.throws(() => evaluate(`bcrypt("${'x'.repeat(73)}")`), /password length exceeds 72 bytes/);
  assert.throws(() => evaluate('bcrypt("fixture", 32)'), /outside allowed inclusive range/);
  assert.throws(() => evaluate('csvdecode("")'), /missing header line/);

  const deferredUuid = await withTerraformPlanEvaluation(async () => evaluate('uuid()'));
  assert.equal(deferredUuid.state, 'unknown');
  assert.deepEqual(deferredUuid.type, stringType);
});

test('evaluates file, hash, fileset and template built-ins from the module directory', (t) => {
  const directory = fixture(t);
  const context = { moduleDirectory: directory };
  assert.equal(evaluate('file("input.txt")', context).value, 'café\n');
  assert.equal(evaluate('filebase64("binary")', context).value, '/wD+');
  assert.equal(evaluate('fileexists("nested/other.txt")', context).value, true);
  assert.equal(evaluate('fileexists("missing")', context).value, false);
  assert.deepEqual(evaluateJson('fileset(".", "**/*.txt")', context), ['input.txt', 'nested/other.txt']);
  assert.equal(evaluate('filemd5("input.txt")', context).value, createHash('md5').update('café\n').digest('hex'));
  assert.equal(evaluate('filesha1("input.txt")', context).value, createHash('sha1').update('café\n').digest('hex'));
  assert.equal(evaluate('filesha256("input.txt")', context).value, createHash('sha256').update('café\n').digest('hex'));
  assert.equal(evaluate('filesha512("input.txt")', context).value, createHash('sha512').update('café\n').digest('hex'));
  assert.equal(evaluate('filebase64sha256("input.txt")', context).value, createHash('sha256').update('café\n').digest('base64'));
  assert.equal(evaluate('filebase64sha512("input.txt")', context).value, createHash('sha512').update('café\n').digest('base64'));
  assert.equal(evaluate('templatefile("greeting.tftpl", { name = "Ada" })', context).value, 'Hello, Ada!');
  assert.equal(evaluate('templatestring(var.template, { name = "Ada" })', {
    scope: { var: objectValue(new Map([['template', stringValue('Hello, ${name}!')]])) },
  }).value, 'Hello, Ada!');
  assert.throws(() => evaluate('file("missing")', context), /no file exists/);
  assert.throws(() => evaluate('templatestring(var.template, { path = "x" })', {
    scope: { var: objectValue(new Map([['template', stringValue('${file("input.txt")}')]])) }, moduleDirectory: directory,
  }), /Cannot use filesystem access function file/);
});
