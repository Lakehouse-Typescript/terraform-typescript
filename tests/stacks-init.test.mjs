import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import test from 'node:test';
import { installStackSources, readStackSourceBundle, resolveInstalledStackSource, StackBundleError, stackBundleDirectory } from '../dist/stacks/bundle.js';
import { bundleVersionSatisfies, parseBundleSource, selectBundleVersion } from '../dist/modules/installer.js';
import { stackProviderPlatforms, stacksInitCommand } from '../dist/commands/stacks-init.js';
import { readLockedProviderSelections } from '../dist/providers/schema.js';
import { writeZipArchive } from '../dist/files/zip-write.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'terraform-stacks-init-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, name, text) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function repository(root) {
  const repo = join(root, 'repository');
  mkdirSync(repo);
  git(repo, ['init', '-q', '--initial-branch=main']);
  write(repo, 'main.tf', 'variable "name" { type = string }\noutput "name" { value = var.name }\nmodule "nested" { source = "./nested" }\n');
  write(repo, 'nested/main.tf', 'output "hello" { value = "hello" }\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial']);
  const config = join(root, 'gitconfig');
  writeFileSync(config, '[url "' + pathToFileURL(repo).href + '"]\n insteadOf = https://fixture.invalid/module.git\n');
  return { repo, env: { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } };
}

function run(root, args, env = {}) {
  writeFileSync(join(root, 'empty.tfrc'), '');
  const result = spawnSync(process.execPath, [cli, 'stacks', ...args], {
    cwd: root, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, TF_CLI_CONFIG_FILE: join(root, 'empty.tfrc'), ...env },
  });
  assert.ifError(result.error);
  return result;
}

test('initializes an empty stack and reports options', (t) => {
  const root = fixture(t);
  const result = run(root, ['init', '-json']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const summary = JSON.parse(result.stdout.trim());
  assert.equal(summary.type, 'initialization_summary');
  assert.deepEqual(summary.initialization, { has_errors: false, has_warnings: false, success: true });
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.terraform/modules/terraform-sources.json'))),
    { terraform_source_bundle: 1 });
  assert.match(readFileSync(join(root, '.terraform.lock.hcl'), 'utf8'), /terraform stacks providers-lock/);
  assert.match(run(root, ['init', '-help']).stdout, /-upgrade/);
  assert.equal(run(root, ['init', '-unknown']).status, 1);
});

test('walks local JSON stacks and nested modules', (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.json', JSON.stringify({ stack: { child: { source: './child' } } }));
  write(root, 'child/main.tfcomponent.hcl', 'component "app" { source = "./module" }\n');
  write(root, 'child/module/main.tf', 'module "nested" { source = "./nested" }\n');
  write(root, 'child/module/nested/main.tf.json', '{"output":{"value":{"value":"ok"}}}');
  const result = run(root, ['init', '-json']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, '.terraform/modules/terraform-sources.json'))),
    { terraform_source_bundle: 1 });
});

test('matches Terraform source hashes and refreshes Git packages on initialization', (t) => {
  const root = fixture(t);
  const { repo, env } = repository(root);
  const stack = join(root, 'stack');
  write(stack, 'main.tfcomponent.hcl', 'component "app" {\n source = "git::https://fixture.invalid/module.git"\n}\n');
  const first = run(stack, ['init', '-json'], env);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const manifest = () => JSON.parse(readFileSync(join(stack, '.terraform/modules/terraform-sources.json')));
  assert.equal(manifest().packages[0].local, 'Q9471ftusJKCtIDOdbWBLsUz3EW5kxCOlFiw6Dypws8');
  write(repo, 'added.tf', 'output "added" { value = 1 }\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'update']);
  const second = run(stack, ['init', '-json'], env);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.notEqual(manifest().packages[0].local, 'Q9471ftusJKCtIDOdbWBLsUz3EW5kxCOlFiw6Dypws8');
  assert.equal(manifest().packages[0].source, 'git::https://fixture.invalid/module.git');
});

test('combines package subdirectories and applies terraformignore', (t) => {
  const root = fixture(t);
  const { repo, env } = repository(root);
  write(repo, '.terraformignore', '*.secret\n.git/\n');
  write(repo, 'ignored.secret', 'private');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'ignore']);
  const stack = join(root, 'stack');
  write(stack, 'main.tfcomponent.hcl', 'component "a" { source = "git::https://fixture.invalid/module.git//nested?ref=main" }\n');
  const result = run(stack, ['init', '-json'], env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const manifest = JSON.parse(readFileSync(join(stack, '.terraform/modules/terraform-sources.json')));
  assert.equal(manifest.packages[0].source, 'git::https://fixture.invalid/module.git?ref=main');
  const installed = join(stack, '.terraform/modules', manifest.packages[0].local);
  assert.equal(readFileSync(join(installed, 'nested/main.tf'), 'utf8'), 'output "hello" { value = "hello" }\n');
  assert.throws(() => readFileSync(join(installed, 'ignored.secret')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(installed, '.git/HEAD')), { code: 'ENOENT' });
});

test('refreshes registry versions on initialization and upgrade', async (t) => {
  const root = fixture(t);
  const { repo, env } = repository(root);
  write(repo, 'nested/nested/main.tf', '');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'nested package']);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const stack = join(root, 'stack');
  write(stack, 'main.tfcomponent.hcl', 'component "app" {\n source = "acme/example/aws//nested"\n version = "~> 1.0"\n}\n'
    + 'component "latest" { source = "acme/example/aws" }\n'
    + 'component "direct" { source = "acme/other/aws" }\n');
  let versions = ['1.0.0', '1.2.0'];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url).href;
    requests += 1;
    if (address.endsWith('/.well-known/terraform.json')) return Response.json({ 'modules.v1': '/v1/' });
    if (address.endsWith('/versions')) return Response.json({ modules: [{ versions: versions.map((version) => ({ version })) }] });
    if (address.endsWith('/download')) return new Response(null, {
      headers: { 'x-terraform-get': address.includes('/acme/other/aws/')
        ? 'git::https://fixture.invalid/module.git?ref=main'
        : 'git::https://fixture.invalid/module.git//nested?ref=main' },
    });
    throw new Error('Unexpected request ' + address);
  });
  const options = { directory: stack, launchDirectory: root };
  const first = await installStackSources(options);
  assert.deepEqual(Object.keys(first.registry[0].versions), ['1.2.0']);
  assert.equal(first.registry[0].source, 'registry.terraform.io/acme/example/aws');
  const firstRequests = requests;
  versions.push('1.3.0');
  const refreshed = await installStackSources(options);
  assert.deepEqual(Object.keys(refreshed.registry[0].versions), ['1.3.0']);
  assert.ok(requests > firstRequests);
  const upgraded = await installStackSources({ ...options, upgrade: true });
  assert.deepEqual(Object.keys(upgraded.registry[0].versions), ['1.3.0']);
  assert.deepEqual(await readStackSourceBundle(stack), upgraded);
});

test('resolves paginated component registries and records nested stacks', async (t) => {
  const root = fixture(t);
  const { repo, env } = repository(root);
  write(repo, 'main.tfcomponent.hcl', 'component "nested" { source = "./nested" }\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'stack']);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const stack = join(root, 'stack');
  write(stack, 'main.tfcomponent.hcl', 'stack "child" {\n source = "registry.example.test/acme/example"\n version = "~> 1.0"\n}\n');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    requests.push(address);
    if (address.pathname.endsWith('/.well-known/terraform.json')) return Response.json({ 'components.v3': '/v3/components/' });
    if (address.pathname.endsWith('/versions')) {
      const version = address.searchParams.get('page[number]') === '1' ? '1.0.0' : '1.2.0';
      return Response.json({ data: [{ type: 'component-versions', attributes: { version } }],
        meta: { pagination: { 'total-pages': 2 } } });
    }
    if (address.pathname.endsWith('/1.2.0/download')) return new Response(null, {
      headers: { 'x-terraform-get': 'git::https://fixture.invalid/module.git//nested' },
    });
    throw new Error('Unexpected request ' + address);
  });
  const bundle = await installStackSources({ directory: stack, launchDirectory: root });
  assert.equal(bundle.components[0].source, 'registry.example.test/acme/example');
  assert.deepEqual(Object.keys(bundle.components[0].versions), ['1.2.0']);
  assert.equal(bundle.components[0].versions['1.2.0'].source, 'git::https://fixture.invalid/module.git//nested');
  assert.ok(requests.some((url) => url.searchParams.get('page[number]') === '2'));
  assert.deepEqual(await readStackSourceBundle(stack), bundle);
});

test('reports missing sources and keeps the prior manifest on failure', (t) => {
  const root = fixture(t);
  assert.equal(run(root, ['init']).status, 0);
  const manifest = join(root, '.terraform/modules/terraform-sources.json');
  const before = readFileSync(manifest, 'utf8');
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "./missing" }\n');
  const result = run(root, ['init', '-json']);
  assert.equal(result.status, 1);
  const events = result.stdout.trim().split('\n').map(JSON.parse);
  assert.equal(events[0].diagnostic.summary, 'Failed to read configuration directory');
  assert.equal(events.at(-1).initialization.success, false);
  assert.equal(readFileSync(manifest, 'utf8'), before);
});

test('validates source forms and rejects unsafe subdirectories', () => {
  assert.deepEqual(parseBundleSource('github.com/acme/example//module?ref=main', 'module'),
    { kind: 'remote', address: 'git::https://github.com/acme/example.git?ref=main', subdirectory: 'module' });
  assert.deepEqual(parseBundleSource('github.com/acme/example/modules/nested', 'module'),
    { kind: 'remote', address: 'git::https://github.com/acme/example.git', subdirectory: 'modules/nested' });
  assert.deepEqual(parseBundleSource('gitlab.com/acme/example//module?ref=main', 'module'),
    { kind: 'remote', address: 'git::https://gitlab.com/acme/example.git?ref=main', subdirectory: 'module' });
  assert.equal(parseBundleSource('gitlab.com/acme/example/aws', 'module').kind, 'registry');
  assert.deepEqual(parseBundleSource('https://example.test/package?archive=tar.gz', 'module'),
    { kind: 'remote', address: 'https://example.test/package?archive=tgz' });
  assert.throws(() => parseBundleSource('git::https://user@example.test/repo.git', 'module'));
  assert.throws(() => parseBundleSource('git::https://example.test/repo.git//../outside', 'module'));
  assert.throws(() => parseBundleSource('https://example.test/source.zip', 'module'));
  assert.throws(() => parseBundleSource('acme/example/aws?ref=main', 'module'));
  assert.throws(() => parseBundleSource('/absolute/module', 'module'));
  assert.throws(() => parseBundleSource('./module/../other', 'module'));
});

test('validates remote module and component addresses and selects compatible versions', () => {
  assert.deepEqual(parseBundleSource('../shared', 'module'), { kind: 'local', path: '../shared' });
  assert.throws(() => parseBundleSource(' ./module', 'module'), /surrounding whitespace/);
  assert.throws(() => parseBundleSource('./module\\nested', 'module'), /forward slashes/);
  assert.throws(() => parseBundleSource('ssh://example.test/repository.git', 'module'), /git::/);
  assert.throws(() => parseBundleSource('https://example.test/repository.git', 'module'), /git::/);
  assert.throws(() => parseBundleSource('git::https://example.test/repository.git?ref=main&depth=1', 'module'), /only one ref/);
  assert.throws(() => parseBundleSource('git::https://example.test/repository.git?ref=main&ref=next', 'module'), /only one ref/);
  assert.throws(() => parseBundleSource('https://example.test/package.tgz?checksum=abc', 'module'), /gzip-compressed tar/);
  assert.throws(() => parseBundleSource('https://example.test/package.zip', 'module'), /gzip-compressed tar/);
  assert.throws(() => parseBundleSource('git::http://example.test/repository.git', 'module'), /HTTPS or SSH/);
  assert.throws(() => parseBundleSource('bitbucket.org/acme/example/aws', 'module'), /Invalid module registry source/);
  assert.throws(() => parseBundleSource('bitbucket.org/acme/example', 'component'), /Invalid component registry source/);
  assert.throws(() => parseBundleSource('registry.example.test/acme/_example/aws', 'module'), /Invalid module registry source/);

  assert.equal(bundleVersionSatisfies('1.2.9', '~> 1.2'), true);
  assert.equal(bundleVersionSatisfies('2.0.0', '~> 1.2'), false);
  assert.equal(bundleVersionSatisfies('1.2.0', '~> 1.2.0'), true);
  assert.equal(bundleVersionSatisfies('1.3.0', '~> 1.2.0'), false);
  assert.equal(bundleVersionSatisfies('1.2.0-alpha.2', '>= 1.2.0-alpha.1, < 1.2.0'), true);
  assert.equal(bundleVersionSatisfies('1.2.0-alpha.2', '>= 1.0.0'), false);
  assert.equal(bundleVersionSatisfies('invalid', undefined), false);
  assert.equal(bundleVersionSatisfies('1.2.0', '!= 1.2.0'), false);
  assert.equal(bundleVersionSatisfies('1.2.0', '> 1.1.0'), true);
  assert.equal(bundleVersionSatisfies('1.2.0', '<= 1.2.0'), true);
  assert.throws(() => bundleVersionSatisfies('1.2.0', '^1.0.0'), /Invalid module version constraint/);
  assert.equal(selectBundleVersion(['1.0.0', '1.2.0', '1.9.0', 'invalid'], '~> 1.2'), '1.9.0');
  assert.equal(selectBundleVersion(['1.2.0-alpha', '1.2.0-alpha.1'], '>= 1.2.0-alpha, < 1.2.0'), '1.2.0-alpha.1');
  assert.equal(selectBundleVersion(['1.2.0-alpha.2', '1.2.0-alpha.10', '1.2.0-alpha.beta'], '>= 1.2.0-alpha.1, < 1.2.0'), '1.2.0-alpha.beta');
  assert.throws(() => selectBundleVersion(['1.0.0'], '>= 2.0.0'), /no version satisfying/);
});

test('resolves installed sources from bundles and rejects unsafe package paths', async (t) => {
  const root = fixture(t);
  const parent = join(root, 'parent');
  const local = join(parent, 'local');
  mkdirSync(local, { recursive: true });
  assert.deepEqual(await resolveInstalledStackSource('./local', 'module', undefined, parent, root,
    { terraform_source_bundle: 1 }), { directory: local });
  await assert.rejects(resolveInstalledStackSource('./missing', 'module', undefined, parent, root,
    { terraform_source_bundle: 1 }), (error) => error.diagnostic.summary === 'Failed to open configuration directory');
  await assert.rejects(resolveInstalledStackSource('./local', 'module', '~> 1.0', parent, root,
    { terraform_source_bundle: 1 }), (error) => error.diagnostic.summary === 'Unsupported version constraints');

  const localName = 'a'.repeat(43);
  const packageDirectory = join(stackBundleDirectory(root), localName);
  const nestedDirectory = join(packageDirectory, 'nested');
  mkdirSync(nestedDirectory, { recursive: true });
  const remote = 'git::https://example.test/package.git?ref=main';
  const registrySource = 'registry.terraform.io/acme/example/aws';
  const bundle = {
    terraform_source_bundle: 1,
    packages: [{ source: remote, local: localName, meta: {} }],
    registry: [{ source: registrySource, versions: { '1.2.0': { source: remote } } }],
    components: [{ source: 'registry.terraform.io/acme/widget', versions: { '1.0.0': { source: remote } } }],
  };
  assert.deepEqual(await resolveInstalledStackSource('acme/example/aws//nested', 'module', '~> 1.0', root, root, bundle),
    { directory: nestedDirectory, version: '1.2.0' });
  assert.deepEqual(await resolveInstalledStackSource('acme/widget', 'component', '~> 1.0', root, root, bundle),
    { directory: packageDirectory, version: '1.0.0' });
  assert.deepEqual(await resolveInstalledStackSource('acme/widget', 'component', undefined, root, root, bundle),
    { directory: packageDirectory, version: '1.0.0' });
  assert.deepEqual(await resolveInstalledStackSource(remote, 'module', undefined, root, root, bundle),
    { directory: packageDirectory });
  await assert.rejects(resolveInstalledStackSource('acme/example/aws', 'module', '~> 2.0', root, root, bundle),
    (error) => error.diagnostic.summary === 'Incomplete source bundle');
  await assert.rejects(resolveInstalledStackSource('acme/missing/aws', 'module', undefined, root, root, bundle),
    (error) => error.diagnostic.summary === 'Incomplete source bundle');
  await assert.rejects(resolveInstalledStackSource('git::https://untracked.test/package.git', 'module', undefined, root, root, bundle),
    (error) => error.diagnostic.summary === 'Incomplete source bundle');
  await assert.rejects(resolveInstalledStackSource('acme/example/aws', 'module', undefined, root, root, {
    ...bundle, registry: [{ source: registrySource, versions: { '1.2.0': { source: './local' } } }],
  }), (error) => error.diagnostic.summary === 'Incomplete source bundle');
  await assert.rejects(resolveInstalledStackSource('git::https://example.test/package.git//not-a-directory?ref=main', 'module', undefined,
    root, root, bundle), (error) => error.diagnostic.summary === 'Incomplete source bundle');
  writeFileSync(join(packageDirectory, 'README.txt'), 'package metadata');
  await assert.rejects(resolveInstalledStackSource('git::https://example.test/package.git//README.txt?ref=main', 'module', undefined,
    root, root, bundle), (error) => error.diagnostic.summary === 'Incomplete source bundle');
  await assert.rejects(resolveInstalledStackSource('http://example.test/package.zip', 'module', undefined, root, root, bundle),
    (error) => error.diagnostic.summary === 'Invalid source address');

  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(packageDirectory, 'escape'), 'dir');
  await assert.rejects(resolveInstalledStackSource('acme/example/aws//escape', 'module', '~> 1.0', root, root, bundle),
    (error) => error.diagnostic.summary === 'Incomplete source bundle');
});

test('validates source bundle manifest entries', async (t) => {
  const root = fixture(t);
  const modules = stackBundleDirectory(root);
  mkdirSync(modules, { recursive: true });
  const filename = join(modules, 'terraform-sources.json');
  const cases = [
    [{ terraform_source_bundle: 2 }, /Invalid Terraform source bundle manifest/],
    [{ terraform_source_bundle: 1, packages: {} }, /Invalid source bundle packages/],
    [{ terraform_source_bundle: 1, packages: [null] }, /Invalid source bundle package/],
    [{ terraform_source_bundle: 1, registry: true }, /Invalid source bundle registry/],
    [{ terraform_source_bundle: 1, registry: [null] }, /Invalid source bundle registry entry/],
    [{ terraform_source_bundle: 1, registry: [{ source: 'acme/example/aws', versions: { '1.0.0': {} } }] }, /Invalid source bundle version/],
  ];
  for (const [manifest, message] of cases) {
    writeFileSync(filename, JSON.stringify(manifest));
    await assert.rejects(readStackSourceBundle(root), message);
  }
  const valid = { terraform_source_bundle: 1,
    packages: [{ source: 'git::https://example.test/package.git', local: 'x'.repeat(43), meta: [] }],
    registry: [{ source: 'acme/example/aws', versions: { '1.0.0': { source: 'git::https://example.test/package.git' } } }],
    components: [{ source: 'acme/widget', versions: { '1.0.0': { source: 'git::https://example.test/package.git', deprecation: 'Use 2.0.0' } } }] };
  writeFileSync(filename, JSON.stringify(valid));
  assert.deepEqual(await readStackSourceBundle(root), {
    terraform_source_bundle: 1,
    packages: [{ source: 'git::https://example.test/package.git', local: 'x'.repeat(43), meta: {} }],
    registry: [{ source: 'acme/example/aws', versions: { '1.0.0': { source: 'git::https://example.test/package.git', deprecation: null } } }],
    components: [{ source: 'acme/widget', versions: { '1.0.0': { source: 'git::https://example.test/package.git', deprecation: 'Use 2.0.0' } } }],
  });
});

test('writes empty source bundles and uses diagnostic summaries as error messages', async (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.hcl', 'component "unresolved" {}\n');
  assert.deepEqual(await installStackSources({ directory: root, launchDirectory: root }), { terraform_source_bundle: 1 });
  assert.deepEqual(await readStackSourceBundle(root), { terraform_source_bundle: 1 });
  const error = new StackBundleError({ severity: 'error', summary: 'Unspecified source bundle error' });
  assert.equal(error.message, 'Unspecified source bundle error');
});

test('installs removed component and stack source declarations', async (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.hcl', 'removed {\n source = "./module"\n from = component.old\n}\n'
    + 'removed {\n source = "./child-stack"\n from = stack.old\n}\n');
  write(root, 'module/main.tf', 'output "value" { value = "module" }\n');
  write(root, 'child-stack/main.tfcomponent.hcl', '');
  assert.deepEqual(await installStackSources({ directory: root, launchDirectory: root }), { terraform_source_bundle: 1 });
});

test('reports unsupported and invalid stack source declarations', async (t) => {
  const root = fixture(t);
  const options = { directory: root, launchDirectory: root };
  write(root, 'main.tfcomponent.hcl', 'component "app" {\n source = "./local"\n version = "~> 1.0"\n}\n');
  await assert.rejects(installStackSources(options), (error) => error.diagnostic.summary === 'Invalid version constraint');
  write(root, 'main.tfcomponent.hcl', 'component "app" {\n source = "https://example.test/package.tgz"\n version = "~> 1.0"\n}\n');
  await assert.rejects(installStackSources(options), (error) => error.diagnostic.summary === 'Invalid version constraint');
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "https://example.test/package.zip" }\n');
  await assert.rejects(installStackSources(options), (error) => error.diagnostic.summary === 'Invalid source address');
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = var.source }\n');
  await assert.rejects(installStackSources(options), (error) => error.diagnostic.summary === 'Invalid source configuration');
});

test('reports registry resolution errors and missing module sources', async (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.hcl', 'component "app" {\n source = "acme/example/aws"\n version = "~> 1.0"\n}\n');
  t.mock.method(globalThis, 'fetch', async () => { throw 'registry is unavailable'; });
  await assert.rejects(installStackSources({ directory: root, launchDirectory: root }), (error) =>
    error.diagnostic.summary === 'Cannot resolve module registry package' && error.diagnostic.detail.includes('registry is unavailable'));

  const second = fixture(t);
  write(second, 'main.tfcomponent.hcl', 'component "app" { source = "./module" }\n');
  write(second, 'module/main.tf', 'module "missing_source" {}\n');
  await assert.rejects(installStackSources({ directory: second, launchDirectory: second }),
    (error) => error.diagnostic.summary === 'Missing module source');
});

test('rejects source cycles and subdirectories that leave installed packages', async (t) => {
  const cycle = fixture(t);
  write(cycle, 'main.tfcomponent.hcl', 'stack "child" { source = "./child" }\n');
  write(cycle, 'child/main.tfcomponent.hcl', 'stack "root" { source = "../" }\n');
  await assert.rejects(installStackSources({ directory: cycle, launchDirectory: cycle }),
    (error) => error.diagnostic.summary === 'Source cycle detected');

  const root = fixture(t);
  const { repo, env } = repository(root);
  write(repo, 'main.tf', 'module "escape" { source = "../" }\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'add escape']);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "git::https://fixture.invalid/module.git" }\n');
  await assert.rejects(installStackSources({ directory: root, launchDirectory: root }),
    (error) => error.diagnostic.summary === 'Invalid local source');
});

test('reports a remote package missing the selected subdirectory', async (t) => {
  const root = fixture(t);
  const { env } = repository(root);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  write(root, 'main.tfcomponent.hcl',
    'component "app" { source = "git::https://fixture.invalid/module.git//missing" }\n');
  await assert.rejects(installStackSources({ directory: root, launchDirectory: root }),
    (error) => error.diagnostic.summary === 'Invalid source subdirectory');
});

test('reports a non-file terraformignore entry in a remote package', async (t) => {
  const root = fixture(t);
  const { repo, env } = repository(root);
  mkdirSync(join(repo, '.terraformignore'));
  write(repo, '.terraformignore/rules', '*.private\n');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'invalid terraformignore']);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "git::https://fixture.invalid/module.git" }\n');
  await assert.rejects(installStackSources({ directory: root, launchDirectory: root }), (error) => error.code === 'EISDIR');
});

test('reports stack and module configuration diagnostics', async (t) => {
  const stack = fixture(t);
  write(stack, 'main.tfcomponent.hcl', 'component "broken" { source =\n');
  await assert.rejects(installStackSources({ directory: stack, launchDirectory: stack }),
    (error) => error.diagnostic?.severity === 'error');

  const module = fixture(t);
  write(module, 'main.tfcomponent.hcl', 'component "app" { source = "./module" }\n');
  write(module, 'module/main.tf', 'resource "broken" {\n');
  await assert.rejects(installStackSources({ directory: module, launchDirectory: module }),
    (error) => error.diagnostic?.severity === 'error');
});

test('rejects a file at the deterministic remote package directory', async (t) => {
  const root = fixture(t);
  const { env } = repository(root);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  write(root, 'main.tfcomponent.hcl', 'component "app" { source = "git::https://fixture.invalid/module.git" }\n');
  await installStackSources({ directory: root, launchDirectory: root });
  const bundle = await readStackSourceBundle(root);
  const packagePath = join(stackBundleDirectory(root), bundle.packages[0].local);
  rmSync(packagePath, { recursive: true, force: true });
  writeFileSync(packagePath, 'occupied by a file');
  await assert.rejects(installStackSources({ directory: root, launchDirectory: root }),
    /invalid package path/);
});

test('rejects remote package links and file names that cannot be represented safely', async (t) => {
  const cases = [
    {
      name: 'outside link',
      setup(root, repo) {
        const outside = join(root, 'outside.txt');
        writeFileSync(outside, 'outside the package');
        symlinkSync(outside, join(repo, 'outside-link'));
      },
      error: /link outside its root/,
    },
    {
      name: 'directory link',
      setup(_root, repo) {
        mkdirSync(join(repo, 'linked-directory'));
        writeFileSync(join(repo, 'linked-directory', 'data'), 'inside the package');
        symlinkSync('linked-directory', join(repo, 'directory-link'), 'dir');
      },
      error: /unsupported file/,
    },
    {
      name: 'newline in file name',
      setup(_root, repo) { writeFileSync(join(repo, 'invalid\nname'), 'cannot be listed safely'); },
      error: /invalid file name/,
    },
  ];
  for (const item of cases) {
    const root = fixture(t);
    const { repo, env } = repository(root);
    item.setup(root, repo);
    git(repo, ['add', '.']);
    git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', item.name]);
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    write(root, 'main.tfcomponent.hcl', 'component "app" { source = "git::https://fixture.invalid/module.git" }\n');
    try {
      await assert.rejects(installStackSources({ directory: root, launchDirectory: root }), item.error);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
});

test('reports the Stacks compatibility version', (t) => {
  const root = fixture(t);
  const version = run(root, ['version', '-json']);
  assert.equal(version.status, 0, version.stderr);
  const info = JSON.parse(version.stdout);
  assert.equal(info.terraform_stacks_plugin_version, '1.4.0');
  assert.match(info.platform, /^[a-z0-9]+_[a-z0-9]+$/);
  assert.deepEqual(JSON.parse(run(root, ['-stacks-version', '-json']).stdout), info);
  assert.equal(run(root, ['version', '-unknown']).status, 1);
});

test('locks origin packages for both Linux platforms and upgrades selections', async (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.hcl',
    'required_providers { demo = { source = "registry.example.test/acme/demo", version = "~> 1.0" } }\n');
  write(root, 'cli.tfrc', 'provider_installation {\n filesystem_mirror { path = "./mirror" }\n}\n');
  const previousDirectory = process.cwd();
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  let versions = ['1.0.0'];
  const archives = new Map();
  t.mock.method(globalThis, 'fetch', async (url) => {
    const address = new URL(url);
    if (address.pathname.endsWith('/.well-known/terraform.json')) return Response.json({ 'providers.v1': '/v1/' });
    if (address.pathname.endsWith('/versions')) return Response.json({ versions: versions.map((version) => ({
      version, protocols: ['6.0'], platforms: [
        { os: 'linux', arch: 'amd64' }, { os: 'linux', arch: 'arm64' },
        { os: 'darwin', arch: 'amd64' }, { os: 'darwin', arch: 'arm64' },
        { os: 'windows', arch: 'amd64' }, { os: 'windows', arch: 'arm64' },
      ],
    })) });
    const match = /\/(\d+\.\d+\.\d+)\/download\/([^/]+)\/([^/]+)$/.exec(address.pathname);
    if (match) {
      const [, version, os, arch] = match;
      const filename = 'demo_' + version + '_' + os + '_' + arch + '.zip';
      const archive = writeZipArchive(new Map([['terraform-provider-demo_v' + version, Buffer.from(filename)]]));
      archives.set(filename, archive);
      const shasum = createHash('sha256').update(archive).digest('hex');
      const signed = await signRegistryManifest(shasum + '  ' + filename + '\n');
      return Response.json({ filename, shasum, download_url: 'https://packages.example.test/' + filename,
        shasums_url: 'https://packages.example.test/' + filename + '.sum',
        shasums_signature_url: 'https://packages.example.test/' + filename + '.sum.sig',
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] } });
    }
    const filename = address.pathname.slice(1);
    if (filename.endsWith('.sum.sig')) {
      const archiveName = filename.slice(0, -8);
      const contents = createHash('sha256').update(archives.get(archiveName)).digest('hex') + '  ' + archiveName + '\n';
      return new Response((await signRegistryManifest(contents)).signature);
    }
    if (filename.endsWith('.sum')) {
      const archiveName = filename.slice(0, -4);
      return new Response(createHash('sha256').update(archives.get(archiveName)).digest('hex') + '  ' + archiveName + '\n');
    }
    if (archives.has(filename)) return new Response(archives.get(filename));
    throw new Error('Unexpected request ' + address);
  });
  const output = [];
  const streams = { stdout: (chunk) => output.push(chunk), stderr: (chunk) => output.push(chunk) };
  try {
    process.chdir(root);
    process.env.TF_CLI_CONFIG_FILE = join(root, 'cli.tfrc');
    process.env.TF_DATA_DIR = join(root, '.terraform');
    assert.equal(await stacksInitCommand(['-json'], root, streams), 0, output.join(''));
    const source = 'registry.example.test/acme/demo';
    const selection = (await readLockedProviderSelections(root)).get(source);
    assert.equal(selection.version, '1.0.0');
    assert.equal(selection.hashes.filter((hash) => hash.startsWith('h1:')).length >= 2, true);
    assert.equal(selection.hashes.filter((hash) => hash.startsWith('zh:')).length >= 2, true);
    assert.doesNotMatch(readFileSync(join(root, '.terraform.lock.hcl'), 'utf8'), /constraints\s*=/);
    for (const platform of ['linux_amd64', 'linux_arm64']) {
      assert.match(readFileSync(join(root, '.terraform/providers', source, '1.0.0', platform, 'terraform-provider-demo_v1.0.0'), 'utf8'), /demo_1.0.0/);
    }
    const secondRunOutputStart = output.length;
    assert.equal(await stacksInitCommand(['-json'], root, streams), 0, output.join(''));
    assert.doesNotMatch(output.slice(secondRunOutputStart).join(''), /provider_(?:lock|fetch)_event/);
    versions = ['1.0.0', '1.1.0'];
    assert.equal(await stacksInitCommand([], root, streams), 0, output.join(''));
    assert.equal((await readLockedProviderSelections(root)).get(source).version, '1.0.0');
    assert.equal(await stacksInitCommand(['-upgrade', '-json'], root, streams), 0, output.join(''));
    const upgraded = (await readLockedProviderSelections(root)).get(source);
    assert.equal(upgraded.version, '1.1.0');
    assert.ok(!upgraded.hashes.some((hash) => selection.hashes.includes(hash)));
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  }
});

test('handles built-in providers, explicit false options, and non-Error failures', async (t) => {
  const root = fixture(t);
  write(root, 'main.tfcomponent.hcl', 'required_providers { terraform = { source = "terraform.io/builtin/terraform" } }\n');
  write(root, 'empty.tfrc', '');
  const previousDirectory = process.cwd();
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  const previousData = process.env.TF_DATA_DIR;
  const output = [];
  const streams = { stdout: (chunk) => output.push(chunk), stderr: (chunk) => output.push(chunk) };
  try {
    process.chdir(root);
    process.env.TF_CLI_CONFIG_FILE = join(root, 'empty.tfrc');
    process.env.TF_DATA_DIR = join(root, '.terraform');
    assert.equal(await stacksInitCommand(['-json'], root, streams), 0, output.join(''));
    assert.doesNotMatch(output.join(''), /provider_(?:lock|fetch)_event/);
    output.length = 0;
    assert.equal(await stacksInitCommand(['-json=false', '-upgrade=false', '-no-color=false'], root, streams), 0, output.join(''));
    assert.match(output.join(''), /Success! Configuration has been initialized/);
    output.length = 0;
    const invalidArguments = {
      [Symbol.iterator]() {
        return { next() { throw 'invalid argument iterator'; } };
      },
    };
    assert.equal(await stacksInitCommand(invalidArguments, root, streams), 1);
    assert.match(output.join(''), /invalid argument iterator/);
  } finally {
    process.chdir(previousDirectory);
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
    if (previousData === undefined) delete process.env.TF_DATA_DIR;
    else process.env.TF_DATA_DIR = previousData;
  }
});

test('maps stack provider lock targets for each host platform and architecture', () => {
  assert.deepEqual(stackProviderPlatforms('win32', 'ia32'), [
    { os: 'linux', architecture: 'amd64' },
    { os: 'linux', architecture: 'arm64' },
    { os: 'windows', architecture: '386' },
  ]);
  assert.deepEqual(stackProviderPlatforms('linux', 'x64'), [
    { os: 'linux', architecture: 'amd64' },
    { os: 'linux', architecture: 'arm64' },
  ]);
  assert.deepEqual(stackProviderPlatforms('darwin', 'arm64'), [
    { os: 'linux', architecture: 'amd64' },
    { os: 'linux', architecture: 'arm64' },
    { os: 'darwin', architecture: 'arm64' },
  ]);
});
