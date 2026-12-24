import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  expressionName, jsonString, literalString, printDiagnostic, readStackProviderRequirements,
  stackLockDefaultPlatforms, stacksProvidersLockCommand,
} from '../dist/commands/stacks-lock.js';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { parseHclJson } from '../dist/hcl/json.js';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { readLockedProviderSelections } from '../dist/providers/schema.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-stacks-lock-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function run(path, ...args) {
  const result = spawnSync(process.execPath, [cli, 'stacks', ...args], { cwd: path, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  return result;
}

test('reads provider requirements from native and JSON component files', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `required_providers {
    demo = { source = "acme/demo", version = "~> 1.2" }
  }`);
  writeFileSync(join(path, 'other.tfcomponent.json'), JSON.stringify({
    required_providers: { terraform: { source: 'terraform.io/builtin/terraform' } },
  }));
  writeFileSync(join(path, 'ignored.tfdeploy.hcl'), 'required_providers { bad = {} }');
  writeFileSync(join(path, '.hidden.tfcomponent.hcl'), 'required_providers { bad = {} }');
  const { requirements, diagnostics } = await readStackProviderRequirements(path);
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(requirements, [
    { localName: 'demo', source: 'registry.terraform.io/acme/demo', constraints: '~> 1.2' },
    { localName: 'terraform', source: 'terraform.io/builtin/terraform' },
  ]);
});

test('reports missing and invalid provider requirements', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `required_providers {
    missing = {}
    version = { source = "acme/demo" }
    invalid = { source = "bad", version = "1.0.0" }
    scalar = "1.0.0"
  }`);
  writeFileSync(join(path, 'other.tfcomponent.json'), '{"required_providers": {"wrong": 12}}');
  const { diagnostics } = await readStackProviderRequirements(path);
  assert.equal(diagnostics.length, 5);
  assert.ok(diagnostics.every((diagnostic) => diagnostic.severity === 'error' && diagnostic.range));
  const result = run(path, 'providers-lock', '-json');
  assert.equal(result.status, 1);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'providers_lock_summary');
  assert.equal(events.at(-1).providers_lock.has_errors, true);
});

test('reads provider requirement arrays and reports non-object stack JSON', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'array.tfcomponent.json'), JSON.stringify({
    required_providers: [
      { '//': 'ignored comment', demo: { source: 'acme/demo', version: '1.0.0' } },
      false,
      { builtin: { source: 'terraform.io/builtin/terraform' } },
    ],
  }));
  writeFileSync(join(path, 'root.tfcomponent.json'), '[]');
  writeFileSync(join(path, 'broken.tfcomponent.json'), '');
  writeFileSync(join(path, 'metadata.tfcomponent.json'), '{"metadata": true}');
  const result = await readStackProviderRequirements(path);
  assert.deepEqual(result.requirements, [
    { localName: 'demo', source: 'registry.terraform.io/acme/demo', constraints: '1.0.0' },
    { localName: 'builtin', source: 'terraform.io/builtin/terraform' },
  ]);
  assert.deepEqual(result.diagnostics.map((item) => item.summary), [
    'Invalid required_providers block', 'Expected a JSON value.',
    'Stack configuration must be a JSON object', 'Stack configuration must be a JSON object',
  ]);
});

test('reports invalid HCL provider blocks and non-static source or version values', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `required_providers "legacy" {
    grouped = { source = "acme/grouped", version = ("~> 1.0") }
    invalid = { source = "acme/\${var.name}", version = "1.0.0" }
    unversioned = { source = "acme/unversioned", version = 1 }
    builtin = { source = "terraform.io/builtin/terraform" }
  }
provider "demo" {}
`);
  const result = await readStackProviderRequirements(path);
  assert.deepEqual(result.requirements, [
    { localName: 'grouped', source: 'registry.terraform.io/acme/grouped', constraints: '~> 1.0' },
    { localName: 'builtin', source: 'terraform.io/builtin/terraform' },
  ]);
  assert.ok(result.diagnostics.some((item) => item.summary === 'Invalid required_providers block'));
  assert.equal(result.diagnostics.filter((item) => item.summary === 'Missing required attribute').length, 2);
});

test('creates an empty lock file and reports command options', (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'stack'));
  writeFileSync(join(path, 'stack', 'main.tfcomponent.hcl'),
    'required_providers { terraform = { source = "terraform.io/builtin/terraform" } }\n');
  const result = run(path, '-chdir=stack', 'providers-lock', '-json', '-platform=linux_amd64');
  assert.equal(result.status, 0, result.stderr);
  const event = JSON.parse(result.stdout);
  assert.equal(event.type, 'providers_lock_summary');
  assert.deepEqual(event.providers_lock, { has_errors: false, has_warnings: false, success: true });
  assert.match(readFileSync(join(path, 'stack', '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);
  assert.match(run(path, 'providers-lock', '-usage').stdout, /-platform/);
  assert.equal(run(path, 'providers-lock', '-platform=invalid').status, 1);
  assert.equal(run(path, 'providers-lock', '-unknown').status, 1);
});

test('uses default stack lock platforms and parses separated platform options', async (t) => {
  const path = directory(t);
  const result = run(path, 'providers-lock', '-json=true');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).providers_lock.success, true);
  assert.match(readFileSync(join(path, '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);

  const output = [];
  const streams = { stdout: (message) => output.push(message), stderr: (message) => output.push(message) };
  assert.equal(await stacksProvidersLockCommand(['-platform', 'linux_amd64', '-json=false', '-unknown'], '.', streams), 1);
  assert.match(output.join(''), /Error locking providers/u);
  assert.doesNotMatch(output.join(''), /"@level"/u);
  output.length = 0;
  assert.equal(await stacksProvidersLockCommand(['-platform'], '.', streams), 1);
  assert.match(output.join(''), /requires an OS_ARCH value/u);
});

test('formats stack lock diagnostics with and without source context', () => {
  const stdout = [];
  const stderr = [];
  const output = { stdout: (message) => stdout.push(message), stderr: (message) => stderr.push(message) };
  printDiagnostic({ severity: 'warning', summary: 'no source context' }, true, output);
  const warning = JSON.parse(stdout.pop());
  assert.equal(warning['@message'], 'Warning: no source context');
  assert.equal(warning.diagnostic.range, undefined);
  printDiagnostic({ severity: 'error', summary: 'unknown source', range: {
    filename: 'missing.tfcomponent.hcl', start: { offset: 2, line: 1, column: 3 }, end: { offset: 4, line: 1, column: 5 },
  } }, true, output, new Map());
  const error = JSON.parse(stdout.pop());
  assert.equal(error.diagnostic.range.start.byte, 2);
  assert.equal(error.diagnostic.snippet, undefined);
  printDiagnostic({ severity: 'error', summary: 'plain output' }, false, output);
  assert.match(stderr.pop(), /plain output/u);
});

test('resolves provider lock names, literals, and default platforms', () => {
  const expression = (source) => {
    const parsed = parseHclExpression(source, 'stack-lock-expression.tf');
    assert.deepEqual(parsed.diagnostics, [], source);
    return parsed.expression;
  };
  assert.equal(expressionName(expression('demo')), 'demo');
  assert.equal(expressionName(expression('"demo"')), 'demo');
  assert.equal(expressionName(expression('(demo)')), 'demo');
  assert.equal(expressionName(expression('local.demo')), undefined);
  assert.equal(expressionName(expression('12')), undefined);
  assert.equal(expressionName({ kind: 'traversal', root: 'provider', steps: [] }), 'provider');
  assert.equal(literalString(expression('"~> 1.0"')), '~> 1.0');
  assert.equal(literalString(expression('("~> 1.0")')), '~> 1.0');
  assert.equal(literalString(expression('"${var.version}"')), undefined);
  assert.equal(literalString(expression('12')), undefined);
  const json = (source) => parseHclJson(source).value;
  assert.equal(jsonString(json('"1.0.0"')), '1.0.0');
  assert.equal(jsonString(json('"%{ if true }1.0.0%{ endif }"')), undefined);
  assert.equal(jsonString(json('1')), undefined);
  assert.equal(jsonString(undefined), undefined);
  assert.deepEqual(stackLockDefaultPlatforms('win32', 'ia32'), [
    { os: 'linux', architecture: 'amd64' }, { os: 'windows', architecture: '386' },
  ]);
  assert.deepEqual(stackLockDefaultPlatforms('darwin', 'arm64'), [
    { os: 'linux', architecture: 'amd64' }, { os: 'darwin', architecture: 'arm64' },
  ]);
});

test('reads stack components through symbolic links', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'source.tfcomponent.hcl'), 'required_providers {}\n');
  symlinkSync(join(path, 'source.tfcomponent.hcl'), join(path, 'linked.tfcomponent.hcl'));
  const result = await readStackProviderRequirements(path);
  assert.equal(result.sources.size, 2);
  assert.deepEqual(result.diagnostics, []);
});

test('reports UTF-8 byte offsets in JSON diagnostics', (t) => {
  const path = directory(t);
  const prefix = '# 🌍\nrequired_providers { ';
  writeFileSync(join(path, 'main.tfcomponent.hcl'), `${prefix}missing = {} }\n`);
  const result = run(path, 'providers-lock', '-json');
  assert.equal(result.status, 1);
  const [event] = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(event.diagnostic.range.start.byte, Buffer.byteLength(prefix));
});

test('locks registry packages for each requested platform', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'),
    'required_providers { demo = { source = "registry.example.test/acme/demo", version = "~> 1.2.0" } }\n');
  const config = join(path, 'cli.tfrc');
  writeFileSync(config, 'provider_installation {\n  direct {}\n}\n');
  const previousDirectory = process.cwd();
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  const archive = writeZipArchive(new Map([['terraform-provider-demo_v1.2.0', Buffer.from('fixture')]]));
  const checksum = createHash('sha256').update(archive).digest('hex');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests.push(address);
    if (address.endsWith('/.well-known/terraform.json')) return Response.json({ 'providers.v1': '/v1/' });
    if (address.endsWith('/versions')) return Response.json({ versions: [{ version: '1.2.0', protocols: ['6.0'],
      platforms: [{ os: 'linux', arch: 'amd64' }, { os: 'darwin', arch: 'arm64' }] }] });
    if (address.includes('/download/')) {
      const signed = await signRegistryManifest(`${checksum}  demo.zip\n`);
      return Response.json({ filename: 'demo.zip', download_url: 'https://packages.example.test/demo.zip', shasum: checksum,
        shasums_url: 'https://packages.example.test/checksums.txt',
        shasums_signature_url: 'https://packages.example.test/checksums.txt.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    if (address.endsWith('/demo.zip')) return new Response(archive);
    if (address.endsWith('/checksums.txt')) return new Response(`${checksum}  demo.zip\n`);
    if (address.endsWith('/checksums.txt.sig')) return new Response((await signRegistryManifest(`${checksum}  demo.zip\n`)).signature);
    throw new Error(`Unexpected request ${address}`);
  });
  const output = [];
  const streams = { stdout: (chunk) => output.push(chunk), stderr: (chunk) => output.push(chunk) };
  try {
    process.chdir(path);
    process.env.TF_CLI_CONFIG_FILE = config;
    process.env.TF_DATA_DIR = join(path, '.terraform');
    const status = await stacksProvidersLockCommand(['-json', '-platform=linux_amd64', '-platform=darwin_arm64'], path, streams);
    assert.equal(status, 0, output.join(''));
    const selection = (await readLockedProviderSelections(path)).get('registry.example.test/acme/demo');
    assert.equal(selection.version, '1.2.0');
    assert.ok(selection.hashes.includes(`zh:${checksum}`));
    assert.ok(requests.some((url) => url.includes('/download/linux/amd64')));
    assert.ok(requests.some((url) => url.includes('/download/darwin/arm64')));
    assert.equal(JSON.parse(output.join('')).providers_lock.success, true);
    assert.match(readFileSync(join(path, '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  }
});

test('reports registry rejections that are not Error objects', async (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), 'required_providers { demo = { source = "registry.example.test/acme/demo", version = "1.0.0" } }\n');
  writeFileSync(join(path, 'cli.tfrc'), 'provider_installation {\n  direct {}\n}\n');
  const previousDirectory = process.cwd();
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  const output = [];
  const streams = { stdout: (chunk) => output.push(chunk), stderr: (chunk) => output.push(chunk) };
  t.mock.method(globalThis, 'fetch', async () => { throw 'registry rejected with a string'; });
  try {
    process.chdir(path);
    process.env.TF_CLI_CONFIG_FILE = join(path, 'cli.tfrc');
    process.env.TF_DATA_DIR = join(path, '.terraform');
    const status = await stacksProvidersLockCommand(['-json', '-platform=linux_amd64'], path, streams);
    assert.equal(status, 1);
    const events = output.join('').trim().split('\n').map(JSON.parse);
    assert.equal(events[0].diagnostic.detail, 'registry rejected with a string');
    assert.equal(events.at(-1).providers_lock.has_errors, true);
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  }
});
