import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { create as createTarArchive } from 'tar';
import { loadConfiguration } from '../dist/config/loader.js';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import {
  bundleModuleCalls, bundleModuleInputs, downloadBundlePackage, installModuleTree, parseBundleSource,
  loadInstalledModuleTree, resolveBundleRegistryComponent, resolveBundleRegistryModule, selectBundleVersion,
  selectInstalledTestModule,
} from '../dist/modules/installer.js';

const archive = writeZipArchive(new Map([
  ['modules/selected/main.tf', Buffer.from('output "name" { value = "selected" }\n')],
  ['modules/other/main.tf', Buffer.from('output "name" { value = "other" }\n')],
  ['modules/v1.0/selected/main.tf', Buffer.from('output "name" { value = "versioned" }\n')],
]));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-distribution-coverage-'));
  const config = join(directory, 'cli.tfrc');
  writeFileSync(config, '');
  const previous = { config: process.env.TF_CLI_CONFIG_FILE, data: process.env.TF_DATA_DIR };
  process.env.TF_CLI_CONFIG_FILE = config;
  process.env.TF_DATA_DIR = join(directory, '.terraform');
  t.after(() => {
    if (previous.config === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previous.config;
    if (previous.data === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previous.data;
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function runGit(directory, args) {
  const result = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function gitFixture(t) {
  const directory = fixture(t);
  const repository = join(directory, 'repository');
  mkdirSync(join(repository, 'module'), { recursive: true });
  runGit(repository, ['init', '-q', '--initial-branch=main']);
  writeFileSync(join(repository, 'main.tf'), 'output "root" { value = "root" }\n');
  writeFileSync(join(repository, 'module', 'main.tf'), 'output "name" { value = "selected" }\n');
  runGit(repository, ['add', '.']);
  runGit(repository, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial']);
  const config = join(directory, 'gitconfig');
  writeFileSync(config, `[url "${pathToFileURL(repository).href}"]\n  insteadOf = https://github.com/acme/example.git\n`);
  const previous = {
    global: process.env.GIT_CONFIG_GLOBAL,
    noSystem: process.env.GIT_CONFIG_NOSYSTEM,
    prompt: process.env.GIT_TERMINAL_PROMPT,
  };
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_TERMINAL_PROMPT = '0';
  t.after(() => {
    if (previous.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous.global;
    if (previous.noSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previous.noSystem;
    if (previous.prompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
    else process.env.GIT_TERMINAL_PROMPT = previous.prompt;
  });
  return directory;
}

test('downloads GitHub shorthand sources through Git and removes repository metadata', async (t) => {
  const directory = gitFixture(t);
  const destination = join(directory, 'downloaded');
  mkdirSync(destination);
  await downloadBundlePackage('github.com/acme/example//module?ref=main', destination, directory, directory);
  assert.match(readFileSync(join(destination, 'module/main.tf'), 'utf8'), /selected/);
  assert.throws(() => readFileSync(join(destination, '.git/HEAD'), 'utf8'), { code: 'ENOENT' });
  const optionsDestination = join(directory, 'git-options');
  mkdirSync(optionsDestination);
  await downloadBundlePackage('git::https://github.com/acme/example.git?ref=main&depth=1&submodules=true',
    optionsDestination, directory, directory);
  assert.match(readFileSync(join(optionsDestination, 'main.tf'), 'utf8'), /root/);
  const missingRef = join(directory, 'missing-ref');
  mkdirSync(missingRef);
  await assert.rejects(downloadBundlePackage('git::https://github.com/acme/example.git?ref=missing',
    missingRef, directory, directory), /Git could not install the module source/);
  await assert.rejects(downloadBundlePackage('github.com/acme', join(directory, 'invalid'), directory, directory),
    /must identify an owner and repository/);

  const originalPath = process.env.PATH;
  try {
    process.env.PATH = '';
    for (const [index, address] of [
      'git::https://github.com/acme/example.git?ref=main',
      'ssh://git@example.test/acme/example.git',
      'git@example.test:acme/example.git',
      'git://example.test/acme/example.git',
    ].entries()) {
      const missingGit = join(directory, `missing-git-${index}`);
      mkdirSync(missingGit);
      await assert.rejects(downloadBundlePackage(address, missingGit, directory, directory),
        /Git is required to install this module source/);
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('rejects invalid Git module options before starting Git', async (t) => {
  const directory = fixture(t);
  assert.throws(() => parseBundleSource('.', 'module'), /canonical form/);
  assert.throws(() => parseBundleSource('github.com/acme', 'module'), /organization and repository/);
  assert.throws(() => parseBundleSource('acme/example', 'module'), /Invalid module registry source/);
  assert.equal(parseBundleSource('github.com/acme/monkeygit', 'module').address, 'git::https://github.com/acme/monkeygit');
  assert.throws(() => parseBundleSource('https://packages.example.test/module.zip?archive=rar', 'module'), /gzip-compressed tar archive/);
  const cases = [
    ['git::https://example.test/module.git?depth=0', /invalid depth/],
    ['git::https://example.test/module.git?depth=not-a-number', /invalid depth/],
    ['git::https://example.test/module.git?ref=%20', /empty ref/],
    ['git::https://example.test/module.git?submodules=maybe', /invalid submodules value/],
    ['git::https://example.test/module.git?unsupported=yes', /query parameter "unsupported" is not supported/],
    ['git::https://example.test/module.git?ref=-option', /invalid ref/],
  ];
  for (const [address, error] of cases) {
    await assert.rejects(downloadBundlePackage(address, join(directory, 'destination'), directory, directory), error);
  }
  await assert.rejects(downloadBundlePackage('acme/example/aws', join(directory, 'destination'), directory, directory),
    /remote package source is required/);
});

test('module metadata discards unused response bodies without masking status errors', async (t) => {
  const directory = fixture(t);
  const canceled = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    const body = new ReadableStream({ cancel() { canceled.push(pathname); throw new Error('cleanup failed'); } });
    if (pathname === '/start') return new Response(body, { headers: { 'x-terraform-get': '/package.zip' } });
    return new Response(body, { status: 503 });
  });
  const destination = join(directory, 'metadata');
  mkdirSync(destination);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/start', destination, directory, directory),
    /HTTP 503/);
  assert.deepEqual(canceled, ['/start', '/package.zip']);
});

test('downloads HTTP archives after a redirect and interprets metadata entities', async (t) => {
  const directory = fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    requests.push(address.href);
    if (address.pathname === '/start') return new Response('discard this response', { status: 302, headers: { location: '/module.zip' } });
    if (address.pathname === '/module.zip') return new Response(archive);
    throw new Error('Unexpected request ' + address.href);
  });
  const destination = join(directory, 'redirected');
  mkdirSync(destination);
  await downloadBundlePackage('https://packages.example.test/start?archive=zip', destination, directory, directory);
  assert.deepEqual(requests, [
    'https://packages.example.test/start', 'https://packages.example.test/module.zip',
  ]);
  assert.match(readFileSync(join(destination, 'modules/selected/main.tf'), 'utf8'), /selected/);

  const metadataRequests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    if (address.pathname === '/no-meta') return new Response('Plain response with no Terraform module metadata.');
    if (address.pathname === '/empty') return new Response(null);
    if (address.pathname === '/empty-archive') return new Response(null);
    if (address.pathname === '/no-location') return new Response('redirect without a location', { status: 302 });
    if (address.pathname === '/no-location') return new Response('redirect without a location', { status: 302 });
    if (address.pathname === '/large') return new Response('x'.repeat(1024 * 1024 + 1));
    if (address.pathname === '/redirect-loop') return new Response(null, { status: 302, headers: { location: '/redirect-loop' } });
    if (address.pathname === '/direct') return new Response('', { headers: { 'x-terraform-get': 'https://packages.example.test/module.zip?archive=zip' } });
    if (address.pathname === '/http-start') return new Response('', { headers: { 'x-terraform-get': 'http://packages.example.test/http-module.zip?archive=zip' } });
    if (address.pathname === '/single-quote') return new Response("<meta content='https://packages.example.test/module.zip?archive=zip' name='terraform-get'>");
    if (address.pathname === '/unquoted') return new Response('<meta name=terraform-get content=https://packages.example.test/module.zip?archive=zip>');
    metadataRequests.push(address.href);
    if (address.pathname === '/landing') {
      return new Response('<meta content="https://packages.example.test/module.zip?value=&#49;&amp;hex=&#x31;&amp;unknown=&bogus;" name="terraform-get">');
    }
    if (address.pathname === '/module.zip' || address.pathname === '/http-module.zip') return new Response(archive);
    throw new Error('Unexpected request ' + address.href);
  });
  const metadataDestination = join(directory, 'metadata');
  mkdirSync(metadataDestination);
  await downloadBundlePackage('https://packages.example.test/landing', metadataDestination, directory, directory);
  assert.deepEqual(metadataRequests, [
    'https://packages.example.test/landing?terraform-get=1',
    'https://packages.example.test/module.zip?value=1&hex=1&unknown=&bogus%3B=',
  ]);
  assert.match(readFileSync(join(metadataDestination, 'modules/selected/main.tf'), 'utf8'), /selected/);
  const noMetadata = join(directory, 'no-metadata');
  mkdirSync(noMetadata);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/no-meta', noMetadata, directory, directory),
    /did not provide a Terraform module source/);
  const emptyBody = join(directory, 'empty-body');
  mkdirSync(emptyBody);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/empty', emptyBody, directory, directory),
    /did not provide a Terraform module source/);
  const largeBody = join(directory, 'large-body');
  mkdirSync(largeBody);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/large', largeBody, directory, directory),
    /exceeds 1048576 bytes/);
  const emptyArchive = join(directory, 'empty-archive');
  mkdirSync(emptyArchive);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/empty-archive?archive=zip', emptyArchive, directory, directory),
    /returned an empty archive/);
  const directHeader = join(directory, 'direct-header');
  mkdirSync(directHeader);
  await downloadBundlePackage('https://packages.example.test/direct', directHeader, directory, directory);
  assert.match(readFileSync(join(directHeader, 'modules/selected/main.tf'), 'utf8'), /selected/);
  const httpPackage = join(directory, 'http-package');
  mkdirSync(httpPackage);
  await downloadBundlePackage('http://packages.example.test/http-start', httpPackage, directory, directory);
  assert.match(readFileSync(join(httpPackage, 'modules/selected/main.tf'), 'utf8'), /selected/);
  for (const [index, page] of ['single-quote', 'unquoted'].entries()) {
    const metadataForm = join(directory, `metadata-form-${index}`);
    mkdirSync(metadataForm);
    await downloadBundlePackage(`https://packages.example.test/${page}`, metadataForm, directory, directory);
    assert.match(readFileSync(join(metadataForm, 'modules/selected/main.tf'), 'utf8'), /selected/);
  }
  const redirectLoop = join(directory, 'redirect-loop');
  mkdirSync(redirectLoop);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/redirect-loop', redirectLoop, directory, directory),
    /exceeded the redirect limit/);
  const noLocation = join(directory, 'no-location');
  mkdirSync(noLocation);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/no-location', noLocation, directory, directory), /has no location/);
});

test('reports invalid registry discovery responses and hides query values in errors', async (t) => {
  const directory = fixture(t);
  const moduleSource = parseBundleSource('registry.example.test/acme/example/aws', 'module');
  const componentSource = parseBundleSource('registry.example.test/acme/example', 'component');
  await assert.rejects(resolveBundleRegistryModule(componentSource, undefined, directory, directory), /module registry source is required/);

  t.mock.method(globalThis, 'fetch', async () => new Response('not json'));
  await assert.rejects(resolveBundleRegistryModule(moduleSource, undefined, directory, directory), /returned invalid JSON/);

  const missingService = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  await assert.rejects(resolveBundleRegistryComponent(componentSource, undefined, missingService, missingService),
    /does not advertise a components.v3 service/);

  const errorDirectory = fixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('failed', { status: 503 }));
  await assert.rejects(downloadBundlePackage('https://packages.example.test/module.zip?token=private',
    join(errorDirectory, 'package'), errorDirectory, errorDirectory), (error) => {
      assert.match(error.message, /HTTP 503/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
});

test('follows Terraform metadata responses to Git module sources', async (t) => {
  const directory = gitFixture(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('', {
    headers: { 'x-terraform-get': 'github.com/acme/example//module?ref=main' },
  }));
  const destination = join(directory, 'metadata-git');
  mkdirSync(destination);
  await downloadBundlePackage('https://packages.example.test/source', destination, directory, directory);
  assert.match(readFileSync(join(destination, 'module', 'main.tf'), 'utf8'), /selected/);
  assert.throws(() => readFileSync(join(destination, '.git/HEAD'), 'utf8'), { code: 'ENOENT' });
});

test('resolves constant module sources, forward locals, and child inputs', async (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'main.tf'), 'variable "prefix" {\n type = string\n const = true\n default = "./child"\n}\n'
    + 'variable "unused" {\n const = true\n default = missing_function()\n}\n'
    + 'variable "suffix" {\n const = true\n default = "./suffix"\n}\n'
    + 'variable "not_constant" {\n const = local.flag\n}\n'
    + 'locals {\n source = local.base\n base = var.prefix\n version = local.version_text\n'
    + ' version_text = "~> 1.0"\n deferred = var.missing\n failing = missing_function()\n}\n'
    + 'module "child" {\n source = local.source\n version = local.version\n'
    + ' local_input = var.prefix\n normal_input = "ignored"\n}\n');
  const rootConfiguration = await loadConfiguration(directory);
  const { scope, calls } = bundleModuleCalls(rootConfiguration, new Map());
  assert.equal(calls[0].source, './child');
  assert.equal(calls[0].version, '~> 1.0');
  assert.equal(scope.var.value.get('prefix').value, './child');
  const supplied = bundleModuleCalls(rootConfiguration, new Map([['prefix', stringValue('./supplied')]]));
  assert.equal(supplied.calls[0].source, './supplied');
  assert.equal(supplied.scope.var.value.get('suffix').value, './suffix');
  const unknownDirectory = fixture(t);
  writeFileSync(join(unknownDirectory, 'main.tf'), 'variable "value" { type = string\n const = true }\nlocals { pending = var.value }\n');
  const unknown = bundleModuleCalls(await loadConfiguration(unknownDirectory), new Map([['value', unknownValue(stringType)]]));
  assert.deepEqual(unknown.calls, []);

  const childDirectory = join(directory, 'child');
  mkdirSync(childDirectory);
  writeFileSync(join(childDirectory, 'main.tf'), 'variable "local_input" { type = string\n const = true }\n'
    + 'variable "normal_input" { type = string }\n');
  const childConfiguration = await loadConfiguration(childDirectory);
  const inputs = bundleModuleInputs(calls[0].block, childConfiguration, scope);
  assert.equal(inputs.size, 1);
  assert.equal(inputs.get('local_input').value, './child');
});

test('accepts configuration files without parsed HCL bodies', async (t) => {
  const directory = fixture(t);
  const configuration = {
    directory,
    files: [{ filename: join(directory, 'main.tf.json'), format: 'json', diagnostics: [] }],
    diagnostics: [],
  };
  assert.deepEqual(bundleModuleCalls(configuration, new Map()).calls, []);
  assert.equal(bundleModuleInputs({ labels: ['child'], body: { items: [] } }, configuration, {}).size, 0);
  const installed = await loadInstalledModuleTree(configuration, { directory });
  assert.deepEqual(installed.root.children, []);
  await installModuleTree(configuration, { directory });
  const attributesOnly = {
    directory,
    files: [{ filename: join(directory, 'attribute.tf'), format: 'hcl', diagnostics: [],
      parseResult: { body: { items: [{ kind: 'attribute', name: 'invalid', value: {} }] }, diagnostics: [] } }],
    diagnostics: [],
  };
  assert.deepEqual(bundleModuleCalls(attributesOnly, new Map()).calls, []);
});

test('reports malformed module manifests and resolves installed test modules', async (t) => {
  const directory = fixture(t);
  const configuration = await loadConfiguration(directory);
  const modulesDirectory = join(directory, '.terraform', 'modules');
  mkdirSync(modulesDirectory, { recursive: true });
  const manifest = join(modulesDirectory, 'modules.json');
  writeFileSync(manifest, '{');
  await assert.rejects(installModuleTree(configuration, { directory }), /Could not parse/);
  writeFileSync(manifest, JSON.stringify([]));
  await assert.rejects(installModuleTree(configuration, { directory }), /must contain an object/);
  writeFileSync(manifest, JSON.stringify({ Modules: 'invalid' }));
  await assert.rejects(installModuleTree(configuration, { directory }), /has no Modules list/);

  const entryDirectory = join(modulesDirectory, 'installed-test');
  mkdirSync(entryDirectory);
  writeFileSync(manifest, JSON.stringify({ Modules: [null, [], { Key: 'test.one', Source: './test',
    Dir: '.terraform/modules/installed-test', Version: 42 }, { Key: 42, Source: './ignored', Dir: '.' }] }));
  const installed = await installModuleTree(configuration, { directory });
  assert.deepEqual(installed.root.children, []);
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).Modules, [
    { Key: '', Source: '', Dir: '.' },
    { Key: 'test.one', Source: './test', Dir: '.terraform/modules/installed-test' },
  ]);
  assert.deepEqual(await selectInstalledTestModule(directory, 'test.one', './test'), {
    directory: entryDirectory, manifestPrefix: 'test.one',
  });
  await assert.rejects(selectInstalledTestModule(directory, 'test.one', './changed'), /not installed for the current source/);
  writeFileSync(manifest, JSON.stringify({ Modules: [{ Key: 'test.missing', Source: './missing', Dir: '.terraform/modules/missing' }] }));
  await assert.rejects(selectInstalledTestModule(directory, 'test.missing', './missing'), /is missing/);

  const unreadable = fixture(t);
  mkdirSync(join(unreadable, '.terraform', 'modules', 'modules.json'), { recursive: true });
  await assert.rejects(installModuleTree(await loadConfiguration(unreadable), { directory: unreadable }), /EISDIR|illegal operation/i);
});

test('loads an installed module tree and reports stale installed entries', async (t) => {
  const directory = fixture(t);
  const modulesDirectory = join(directory, '.terraform', 'modules');
  const childDirectory = join(modulesDirectory, 'child');
  const leafDirectory = join(modulesDirectory, 'leaf');
  mkdirSync(childDirectory, { recursive: true });
  mkdirSync(leafDirectory, { recursive: true });
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(childDirectory, 'main.tf'), 'module "leaf" { source = "../leaf" }\n');
  writeFileSync(join(leafDirectory, 'main.tf'), 'output "ready" { value = true }\n');
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
    { Key: 'child', Source: './child', Dir: '.terraform/modules/child' },
    { Key: 'child.leaf', Source: '../leaf', Dir: '.terraform/modules/leaf' },
  ] }));

  const installed = await loadInstalledModuleTree(await loadConfiguration(directory), {
    directory, includeSource: true,
  });
  assert.equal(installed.root.children[0].name, 'child');
  assert.equal(installed.root.children[0].children[0].address, 'child.leaf');
  assert.equal(installed.configurations.length, 3);
  assert.ok(installed.configurations[1].files[0].source);

  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./changed" }\n');
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /not installed for the current source/);
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
    { Key: 'child', Source: './child', Dir: '.terraform/modules/missing' },
  ] }));
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /is missing from the installed module directory/);

  writeFileSync(join(directory, 'main.tf'), 'module "child" {}\n');
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /requires a literal source argument/);
  writeFileSync(join(directory, 'main.tf'), 'module "bad.name" { source = "./child" }\n');
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /valid module name/);
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(childDirectory, 'main.tf'), 'resource "broken" {\n');
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
    { Key: 'child', Source: './child', Dir: '.terraform/modules/child' },
  ] }));
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /has invalid configuration/);
  writeFileSync(join(childDirectory, 'main.tf'), 'module "parent" { source = "../" }\n');
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
    { Key: 'child', Source: './child', Dir: '.terraform/modules/child' },
    { Key: 'child.parent', Source: '../', Dir: '.' },
  ] }));
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(directory), { directory }), /cycle detected/);
});

test('rejects module trees deeper than the supported nesting limit', async (t) => {
  const installDirectory = fixture(t);
  writeFileSync(join(installDirectory, 'main.tf'), 'module "m0" { source = "./m0" }\n');
  for (let index = 0; index <= 100; index += 1) {
    const moduleDirectory = join(installDirectory, `m${index}`);
    mkdirSync(moduleDirectory);
    writeFileSync(join(moduleDirectory, 'main.tf'), index < 100
      ? `module "m${index + 1}" { source = "../m${index + 1}" }\n`
      : 'output "ready" { value = true }\n');
  }
  await assert.rejects(installModuleTree(await loadConfiguration(installDirectory), { directory: installDirectory }), /exceeds 100 levels/);

  const installedDirectory = fixture(t);
  writeFileSync(join(installedDirectory, 'main.tf'), 'module "m0" { source = "./m0" }\n');
  const modulesDirectory = join(installedDirectory, '.terraform', 'modules');
  const entries = [];
  const prefix = [];
  for (let index = 0; index <= 100; index += 1) {
    const moduleDirectory = join(modulesDirectory, `m${index}`);
    mkdirSync(moduleDirectory, { recursive: true });
    const source = index === 0 ? './m0' : `../m${index}`;
    prefix.push(`m${index}`);
    entries.push({ Key: prefix.join('.'), Source: source, Dir: `.terraform/modules/m${index}` });
    writeFileSync(join(moduleDirectory, 'main.tf'), index < 100
      ? `module "m${index + 1}" { source = "../m${index + 1}" }\n`
      : 'output "ready" { value = true }\n');
  }
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: entries }));
  await assert.rejects(loadInstalledModuleTree(await loadConfiguration(installedDirectory), { directory: installedDirectory }), /exceeds 100 levels/);
});

test('installs a declared test module using its synthetic module address', async (t) => {
  const directory = fixture(t);
  const callDirectory = join(directory, 'test-source');
  const childDirectory = join(directory, '.terraform', 'modules', 'test', 'child');
  mkdirSync(callDirectory, { recursive: true });
  mkdirSync(childDirectory, { recursive: true });
  writeFileSync(join(callDirectory, 'main.tf'), 'module "child" { source = "https://packages.example.test/module.zip" }\n');
  writeFileSync(join(childDirectory, 'main.tf'), 'output "ready" { value = true }\n');
  const callConfiguration = await loadConfiguration(callDirectory);
  const call = callConfiguration.files[0].parseResult.body.items.find((item) => item.kind === 'block');
  const modulesDirectory = join(directory, '.terraform', 'modules');
  writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
    { Key: 'test.child', Source: 'https://packages.example.test/module.zip', Dir: '.terraform/modules/test/child' },
  ] }));
  const rootConfiguration = await loadConfiguration(directory);
  const installed = await installModuleTree(rootConfiguration, {
    directory,
    testModules: [{ key: 'test.child', block: call }],
  });
  assert.deepEqual(installed.root.children, []);
  assert.equal(installed.configurations.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(join(modulesDirectory, 'modules.json'), 'utf8')).Modules.map((item) => item.Key), ['', 'test.child']);
});

test('reuses compatible cached Git and registry modules', async (t) => {
  for (const item of [
    { source: 'github.com/acme/example//module?ref=main', version: undefined },
    { source: 'registry.example.test/acme/example/aws', version: '1.2.0', constraint: '~> 1.0' },
  ]) {
    const directory = fixture(t);
    const cachedDirectory = join(directory, '.terraform', 'modules', 'child');
    mkdirSync(cachedDirectory, { recursive: true });
    writeFileSync(join(cachedDirectory, 'main.tf'), 'output "cached" { value = true }\n');
    writeFileSync(join(directory, 'main.tf'), `module "child" {\n source = "${item.source}"\n${item.constraint ? ` version = "${item.constraint}"\n` : ''}}\n`);
    const modulesDirectory = join(directory, '.terraform', 'modules');
    writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [{
      Key: 'child', Source: item.source, Dir: '.terraform/modules/child', ...(item.version ? { Version: item.version } : {}),
    }] }));
    const result = await installModuleTree(await loadConfiguration(directory), { directory });
    assert.equal(result.root.children[0].directory, cachedDirectory);
    assert.equal(result.root.children[0].version, item.version);
  }
});

test('installs prerelease versions from a module registry', async (t) => {
  const directory = fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    requests.push(address.pathname);
    if (address.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'modules.v1': 'https://registry.example.test/v1' });
    }
    if (address.pathname.endsWith('/versions')) {
      return Response.json({ modules: [{ versions: [null, { version: '1.0.0-alpha' }, { version: '1.0.0-beta' }, { version: 2 }] }] });
    }
    if (address.pathname.endsWith('/download')) {
      return new Response(null, { status: 204, headers: { 'x-terraform-get': 'https://packages.example.test/module.zip?archive=zip' } });
    }
    if (address.pathname === '/module.zip') return new Response(archive);
    throw new Error('Unexpected request ' + address.href);
  });
  writeFileSync(join(directory, 'main.tf'), 'module "child" {\n source = "acme/example/aws"\n version = ">= 1.0.0-alpha, < 1.0.0"\n}\n');
  const installed = await installModuleTree(await loadConfiguration(directory), { directory });
  assert.equal(installed.root.children[0].version, '1.0.0-beta');
  assert.deepEqual(requests, [
    '/.well-known/terraform.json', '/v1/acme/example/aws/versions',
    '/v1/acme/example/aws/1.0.0-beta/download', '/module.zip',
  ]);
});

test('resolves component registry pages and rejects malformed page data', async (t) => {
  const directory = fixture(t);
  const source = parseBundleSource('components.example.test/acme/widget', 'component');
  const moduleSource = parseBundleSource('registry.example.test/acme/widget/aws', 'module');
  await assert.rejects(resolveBundleRegistryComponent(moduleSource, undefined, directory, directory), /component registry source is required/);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    requests.push(address.href);
    if (address.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'components.v3': 'https://components.example.test/v3' });
    }
    if (address.pathname.endsWith('/versions')) {
      return address.searchParams.get('page[number]') === '1'
        ? Response.json({ data: [null, {}, { attributes: { version: '1.0.0' } }, { attributes: { version: 12 } }],
          meta: { pagination: { 'total-pages': 2 } } })
        : Response.json({ data: [{ attributes: { version: '1.2.0' } }] });
    }
    if (address.pathname.endsWith('/download')) {
      return new Response(null, { status: 204, headers: { 'x-terraform-get': 'https://packages.example.test/widget.tgz' } });
    }
    throw new Error('Unexpected request ' + address.href);
  });
  assert.deepEqual(await resolveBundleRegistryComponent(source, '~> 1.0', directory, directory), {
    version: '1.2.0', source: 'https://packages.example.test/widget.tgz',
  });
  assert.equal(requests.length, 4);
  assert.match(requests[1], /page%5Bnumber%5D=1/);
  assert.match(requests[2], /page%5Bnumber%5D=2/);

  const invalid = fixture(t);
  t.mock.method(globalThis, 'fetch', async (url) => new URL(url).pathname === '/.well-known/terraform.json'
    ? Response.json({ 'components.v3': 'https://components.example.test/v3/' })
    : Response.json({ data: 'invalid' }));
  await assert.rejects(resolveBundleRegistryComponent(source, undefined, invalid, invalid), /Invalid component registry versions response/);

  const excessive = fixture(t);
  t.mock.method(globalThis, 'fetch', async (url) => new URL(url).pathname === '/.well-known/terraform.json'
    ? Response.json({ 'components.v3': 'https://components.example.test/v3/' })
    : Response.json({ data: [], meta: { pagination: { 'total-pages': 1001 } } }));
  await assert.rejects(resolveBundleRegistryComponent(source, undefined, excessive, excessive), /too many version pages/);
});

test('rejects invalid module registry source addresses and service URLs', async (t) => {
  const badAddress = fixture(t);
  writeFileSync(join(badAddress, 'main.tf'), 'module "child" { source = "not-a-registry-address" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(badAddress), { directory: badAddress }), /not a valid registry address/);

  const badService = fixture(t);
  t.mock.method(globalThis, 'fetch', async (url) => new URL(url).host === 'registry.example.test'
    ? Response.json({})
    : Response.json({ 'modules.v1': 'http://registry.example.test/v1/' }));
  writeFileSync(join(badService, 'main.tf'), 'module "child" { source = "acme/example/aws" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(badService), { directory: badService }), /must use HTTPS/);
  const missingService = fixture(t);
  writeFileSync(join(missingService, 'main.tf'), 'module "child" { source = "registry.example.test/acme/example/aws" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(missingService), { directory: missingService }), /does not advertise a modules.v1 service/);
});

test('reports empty registry versions and missing download metadata', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    if (address.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'modules.v1': `https://${address.host}/v1` });
    }
    if (address.pathname.endsWith('/versions')) {
      if (address.host === 'registry.terraform.io') return Response.json({ modules: [] });
      if (address.host === 'registry-empty.example.test') return Response.json({ modules: [{ versions: 'invalid' }] });
      return Response.json({ modules: [{ versions: [{ version: '1.0.0' }] }] });
    }
    if (address.pathname.endsWith('/download')) return new Response(null, { status: 204 });
    throw new Error('Unexpected request ' + address.href);
  });
  const empty = fixture(t);
  writeFileSync(join(empty, 'main.tf'), 'module "child" { source = "acme/example/aws" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(empty), { directory: empty }), /unconstrained requirement/);
  const invalidVersions = fixture(t);
  writeFileSync(join(invalidVersions, 'main.tf'), 'module "child" { source = "registry-empty.example.test/acme/example/aws" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(invalidVersions), { directory: invalidVersions }), /unconstrained requirement/);
  const missingMetadata = fixture(t);
  writeFileSync(join(missingMetadata, 'main.tf'), 'module "child" { source = "registry.example.test/acme/example/aws" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(missingMetadata), { directory: missingMetadata }), /did not provide X-Terraform-Get/);
});

test('sends registry credentials and removes them after a cross-origin redirect', async (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'cli.tfrc'), 'credentials "registry.example.test" { token = "fixture-secret" }\n');
  writeFileSync(join(directory, 'main.tf'), 'module "child" { source = "registry.example.test/acme/example/aws" }\n');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const address = new URL(url);
    requests.push({ pathname: address.pathname, authorization: new Headers(options?.headers).get('authorization') });
    if (address.pathname === '/.well-known/terraform.json') {
      return Response.json({ 'modules.v1': 'https://registry.example.test/v1/' });
    }
    if (address.pathname.endsWith('/versions')) {
      return Response.json({ modules: [{ versions: [{ version: '1.0.0' }] }] });
    }
    if (address.pathname.endsWith('/download')) {
      return new Response(null, { status: 204, headers: { 'x-terraform-get': 'https://registry.example.test/archive?archive=zip' } });
    }
    if (address.pathname === '/archive') {
      return new Response(null, { status: 302, headers: { location: 'https://packages.example.test/module.zip' } });
    }
    if (address.pathname === '/module.zip') return new Response(archive);
    throw new Error('Unexpected request ' + address.href);
  });
  await installModuleTree(await loadConfiguration(directory), { directory });
  assert.equal(requests.filter((request) => request.pathname !== '/module.zip').every(
    (request) => request.authorization === 'Bearer fixture-secret'), true);
  assert.equal(requests.find((request) => request.pathname === '/module.zip').authorization, null);
});

test('sends CLI credentials while resolving HTTP module metadata', async (t) => {
  const directory = fixture(t);
  writeFileSync(join(directory, 'cli.tfrc'), 'credentials "packages.example.test" { token = "fixture-secret" }\n');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const address = new URL(url);
    requests.push({ pathname: address.pathname, authorization: new Headers(options?.headers).get('authorization') });
    if (address.pathname === '/source') {
      return new Response('', { headers: { 'x-terraform-get': 'https://packages.example.test/module.zip?archive=zip' } });
    }
    if (address.pathname === '/module.zip') return new Response(archive);
    throw new Error('Unexpected request ' + address.href);
  });
  const destination = join(directory, 'downloaded');
  mkdirSync(destination);
  await downloadBundlePackage('https://packages.example.test/source', destination, directory, directory);
  assert.deepEqual(requests.map((request) => request.authorization), ['Bearer fixture-secret', 'Bearer fixture-secret']);
});

test('keeps cached module data when replacement and manifest writes fail', async (t) => {
  const source = 'https://packages.example.test/module.zip?archive=zip';
  t.mock.method(globalThis, 'fetch', async () => new Response(archive));
  const installWithFailure = async (rollbackBlocked, backupMoveFailure = false) => {
    const directory = fixture(t);
    const modulesDirectory = join(directory, '.terraform', 'modules');
    const target = join(modulesDirectory, 'child');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'main.tf'), 'output "old" { value = true }\n');
    writeFileSync(join(directory, 'main.tf'), `module "child" { source = "${source}" }\n`);
    writeFileSync(join(modulesDirectory, 'modules.json'), JSON.stringify({ Modules: [
      { Key: 'child', Source: source, Dir: '.terraform/modules/child' },
    ] }));
    const actualRename = fsPromises.rename;
    const mock = t.mock.method(fsPromises, 'rename', async (from, to) => {
      const oldPath = String(from);
      const newPath = String(to);
      if (backupMoveFailure && oldPath === target) {
        const error = new Error('injected backup failure');
        error.code = 'EACCES';
        throw error;
      }
      if (oldPath.includes('.module-install-') && newPath === target) throw new Error('injected module swap failure');
      if (rollbackBlocked && oldPath.startsWith(`${target}.old-`) && newPath === target) {
        throw new Error('injected rollback failure');
      }
      return actualRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(installModuleTree(await loadConfiguration(directory), { directory, upgrade: true }),
        backupMoveFailure ? /injected backup failure/ : /injected module swap failure/);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    if (!rollbackBlocked || backupMoveFailure) {
      assert.match(readFileSync(join(target, 'main.tf'), 'utf8'), /old/);
    } else {
      const backup = readdirSync(modulesDirectory).find((name) => name.startsWith('child.old-'));
      assert.ok(backup);
      assert.match(readFileSync(join(modulesDirectory, backup, 'main.tf'), 'utf8'), /old/);
    }
  };
  await installWithFailure(false);
  await installWithFailure(true);
  await installWithFailure(false, true);

  const directory = fixture(t);
  const modulesDirectory = join(directory, '.terraform', 'modules');
  const manifest = join(modulesDirectory, 'modules.json');
  mkdirSync(modulesDirectory, { recursive: true });
  writeFileSync(manifest, JSON.stringify({ Modules: [{ Key: '', Source: '', Dir: '.' }] }));
  const actualRename = fsPromises.rename;
  const mock = t.mock.method(fsPromises, 'rename', async (from, to) => {
    if (String(to) === manifest) {
      rmSync(manifest, { force: true });
      mkdirSync(manifest);
    }
    return actualRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(installModuleTree(await loadConfiguration(directory), { directory }), /EISDIR|illegal operation/i);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readdirSync(modulesDirectory).filter((name) => name.startsWith('modules.json.tmp-')).length, 0);
});

test('selects globbed module subdirectories and reports ambiguous patterns', async (t) => {
  const directory = fixture(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(new URL(url).href);
    return new Response(archive);
  });
  const install = async (pattern, name) => {
    writeFileSync(join(directory, 'main.tf'), `module "${name}" { source = "https://packages.example.test/module.zip//${pattern}" }\n`);
    const configuration = await loadConfiguration(directory);
    return installModuleTree(configuration, { directory, launchDirectory: directory });
  };
  const selected = await install('modules/[s]elected', 'selected');
  assert.match(readFileSync(join(selected.root.children[0].directory, 'main.tf'), 'utf8'), /selected/);
  await assert.rejects(install('modules/[so]*', 'ambiguous'), /matched 2 entries; expected one/);
  await assert.rejects(install('modules/[selected', 'unclosed'), /has an unclosed character range/);
  await assert.rejects(install('modules/[]', 'empty'), /has an empty character range/);
  await assert.rejects(install('modules/missing', 'missing'), /does not contain directory/);
  const negated = await install('modules/[!o]elected', 'negated');
  assert.match(readFileSync(join(negated.root.children[0].directory, 'main.tf'), 'utf8'), /selected/);
  const singleCharacter = await install('modules/s%3Flected', 'single_character');
  assert.match(readFileSync(join(singleCharacter.root.children[0].directory, 'main.tf'), 'utf8'), /selected/);
  const escapedRegularExpression = await install('modules/v%3F.0/selected', 'escaped_regular_expression');
  assert.match(readFileSync(join(escapedRegularExpression.root.children[0].directory, 'main.tf'), 'utf8'), /versioned/);
  assert.equal(requests.length, 8);
});

test('extracts gzip tar archives and applies every module version operator', async (t) => {
  const directory = fixture(t);
  const contents = join(directory, 'tar-source');
  mkdirSync(join(contents, 'modules', 'selected'), { recursive: true });
  writeFileSync(join(contents, 'modules', 'selected', 'main.tf'), 'output "name" { value = "tar" }\n');
  const tarFilename = join(directory, 'module.tgz');
  await createTarArchive({ gzip: true, file: tarFilename, cwd: contents }, ['modules']);
  const tarArchive = readFileSync(tarFilename);
  t.mock.method(globalThis, 'fetch', async () => new Response(tarArchive));
  const destination = join(directory, 'downloaded-tar');
  mkdirSync(destination);
  await downloadBundlePackage('https://packages.example.test/module.tgz', destination, directory, directory);
  assert.match(readFileSync(join(destination, 'modules/selected/main.tf'), 'utf8'), /tar/);
  for (const [index, address] of [
    'https://packages.example.test/module?archive=tar',
    'https://packages.example.test/archive/tarball',
  ].entries()) {
    const tarFormat = join(directory, `tar-format-${index}`);
    mkdirSync(tarFormat);
    await downloadBundlePackage(address, tarFormat, directory, directory);
    assert.match(readFileSync(join(tarFormat, 'modules/selected/main.tf'), 'utf8'), /tar/);
  }
  const archiveFalse = join(directory, 'archive-false');
  mkdirSync(archiveFalse);
  await assert.rejects(downloadBundlePackage('https://packages.example.test/module?archive=false', archiveFalse, directory, directory),
    /did not provide a Terraform module source/);

  const versions = ['1.0.0', '1.2.0', '2.0.0'];
  assert.equal(selectBundleVersion(versions, '= 1.0.0'), '1.0.0');
  assert.equal(selectBundleVersion(versions, '!= 1.0.0'), '2.0.0');
  assert.equal(selectBundleVersion(versions, '> 1.0.0'), '2.0.0');
  assert.equal(selectBundleVersion(versions, '>= 1.2.0'), '2.0.0');
  assert.equal(selectBundleVersion(versions, '< 2.0.0'), '1.2.0');
  assert.equal(selectBundleVersion(versions, '<= 1.2.0'), '1.2.0');
  assert.equal(selectBundleVersion(versions, '~> 1.2.0'), '1.2.0');
  assert.equal(selectBundleVersion(['1.0.0-alpha', '1.0.0'], '>= 1.0.0-alpha'), '1.0.0');
  assert.throws(() => selectBundleVersion([], undefined), /unconstrained requirement/);
});

test('rejects invalid module declarations, cycles, and child configuration errors', async (t) => {
  for (const [source, message] of [
    ['module "bad.name" { source = "./child" }\n', /valid module name/],
    ['module "child" {}\n', /requires a literal source argument/],
    ['module "child" {\n source = "./child"\n version = "1.0.0"\n}\n', /does not accept a version constraint/],
    ['module "child" {\n source = 42\n}\n', /must resolve to a known, non-sensitive string/],
    ['module "child" {\n source = "./missing"\n}\n', /is not a directory/],
    ['module "child" {\n source = "https://packages.example.test/module.zip"\n version = "1.0.0"\n}\n', /version constraint with a non-registry source/],
  ]) {
    const directory = fixture(t);
    writeFileSync(join(directory, 'main.tf'), source);
    const configuration = await loadConfiguration(directory);
    await assert.rejects(installModuleTree(configuration, { directory }), message);
  }

  const cycle = fixture(t);
  mkdirSync(join(cycle, 'child'));
  writeFileSync(join(cycle, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(cycle, 'child', 'main.tf'), 'module "parent" { source = "../" }\n');
  await assert.rejects(installModuleTree(await loadConfiguration(cycle), { directory: cycle }), /cycle detected/);

  const invalid = fixture(t);
  mkdirSync(join(invalid, 'child'));
  writeFileSync(join(invalid, 'main.tf'), 'module "child" { source = "./child" }\n');
  writeFileSync(join(invalid, 'child', 'main.tf'), 'resource "broken" {\n');
  await assert.rejects(installModuleTree(await loadConfiguration(invalid), { directory: invalid }), /has invalid configuration/);
});
