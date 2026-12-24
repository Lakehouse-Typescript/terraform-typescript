import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { homedir, tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import {
  credentialForHost,
  credentialFromHelper,
  credentialsFilePath,
  findCredentialHelper,
  loadTerraformCliConfiguration,
  normalizeProviderPattern,
  providerMethodMatches,
  runCredentialHelper,
  terraformCredentialHosts,
} from '../dist/providers/cli-config.js';

async function isolatedHome(t, source = '') {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-cli-config-coverage-'));
  const filename = join(directory, 'cli.tfrc');
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'TF_CLI_CONFIG_FILE', 'TF_TOKEN_example_test', 'TF_TOKEN_example__test'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.APPDATA = directory;
  process.env.TF_CLI_CONFIG_FILE = filename;
  delete process.env.TF_TOKEN_example_test;
  delete process.env.TF_TOKEN_example__test;
  await writeFile(filename, source);
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, filename };
}

test('covers CLI configuration syntax, duplicate blocks, and installation validation', async (t) => {
  const { directory, filename } = await isolatedHome(t);
  const load = async (source, options) => {
    await writeFile(filename, source);
    return loadTerraformCliConfiguration(directory, directory, options);
  };

  await assert.rejects(load('provider_installation {'), /Expected closing brace/);
  await assert.rejects(load('credentials { token = "secret" }'), /requires a host label and token/);
  await assert.rejects(load('credentials "example.test" {}'), /requires a host label and token/);
  await assert.rejects(load('credentials_helper "first" {}\ncredentials_helper "second" {}'), /Only one credentials_helper/);
  await assert.rejects(load('credentials_helper {}'), /requires a helper name label/);
  await assert.rejects(load('credentials_helper "fixture" { args = "one" }'), /must be a list of strings/);
  await assert.rejects(load('provider_installation {\n  direct {}\n}\nprovider_installation {\n  direct {}\n}'), /Only one provider_installation/);
  await assert.rejects(load('provider_installation {}'), /at least one installation method/);
  await assert.rejects(load('plugin_cache_dir = 7'), /plugin_cache_dir .* requires a string path/);
  await assert.rejects(load('provider_installation {\n  direct { include = [1] }\n}'), /must contain only strings/);
  await assert.rejects(load('provider_installation {\n  filesystem_mirror { path = "" }\n}'), /filesystem_mirror .* requires a path/);
  await assert.rejects(load('provider_installation {\n  network_mirror { url = "" }\n}'), /network_mirror .* requires a url/);
  await assert.rejects(load('provider_installation {\n  unsupported {}\n}'), /not supported/);

  for (const url of [
    'http://mirror.example.test/',
    'https://user:pass@mirror.example.test/',
    'https://mirror.example.test/path',
    'not a URL',
  ]) {
    await assert.rejects(load(`provider_installation {\n  network_mirror { url = ${JSON.stringify(url)} }\n}`));
  }

  const ignored = await load('provider_installation {\n  direct {}\n}', { ignoreProviderInstallation: true });
  assert.equal(ignored.providerInstallation, undefined);
  assert.deepEqual(ignored.impliedFilesystemMirrors, []);

  const configured = await load('plugin_cache_dir = "~/cache"');
  assert.equal(configured.pluginCacheDirectory, join(directory, 'cache'));
  assert.equal((await load(`plugin_cache_dir = ${JSON.stringify('~')}`)).pluginCacheDirectory, directory);
  assert.equal((await load(`plugin_cache_dir = ${JSON.stringify('~\\cache')}`)).pluginCacheDirectory, join(directory, 'cache'));
  const previousExpandedPath = process.env.TERRAFORM_CLI_CONFIG_COVERAGE_PATH;
  process.env.TERRAFORM_CLI_CONFIG_COVERAGE_PATH = join(directory, 'expanded');
  try {
    const variablePath = await load('plugin_cache_dir = "${TERRAFORM_CLI_CONFIG_COVERAGE_PATH}/cache"');
    assert.equal(variablePath.pluginCacheDirectory, join(directory, 'expanded', 'cache'));
    const simpleVariablePath = await load('plugin_cache_dir = "$TERRAFORM_CLI_CONFIG_COVERAGE_PATH/cache"');
    assert.equal(simpleVariablePath.pluginCacheDirectory, join(directory, 'expanded', 'cache'));
  } finally {
    if (previousExpandedPath === undefined) delete process.env.TERRAFORM_CLI_CONFIG_COVERAGE_PATH;
    else process.env.TERRAFORM_CLI_CONFIG_COVERAGE_PATH = previousExpandedPath;
  }
  const grouped = await load('plugin_cache_dir = ("cache")');
  assert.equal(grouped.pluginCacheDirectory, join(directory, 'cache'));

  const methods = await load(`provider_installation {
  mode = "test"
  direct {
    include = ["example/*"]
    exclude = ["example/blocked"]
  }
  filesystem_mirror { path = "~/mirror" }
  filesystem_mirror { path = "relative-mirror" }
  network_mirror { url = "https://mirror.example.test/base/" }
}`);
  assert.equal(methods.providerInstallation.length, 4);
  assert.equal(methods.providerInstallation[1].path, join(directory, 'mirror'));
  assert.equal(methods.providerInstallation[2].path, join(directory, 'relative-mirror'));
  assert.equal(methods.providerInstallation[3].url.href, 'https://mirror.example.test/base/');
  assert.equal(providerMethodMatches(methods.providerInstallation[0], 'registry.terraform.io/example/allowed'), true);
  assert.equal(providerMethodMatches(methods.providerInstallation[0], 'registry.terraform.io/example/blocked'), false);
  assert.equal(providerMethodMatches({ kind: 'direct', include: [], exclude: [] }, 'example/demo'), true);
  assert.equal(normalizeProviderPattern('registry.terraform.io/example/demo'), 'registry.terraform.io/example/demo');
  const absoluteMirror = join(directory, 'absolute-mirror');
  const absolute = await load(`provider_installation {\n  filesystem_mirror {\n    path = ${JSON.stringify(absoluteMirror)}\n  }\n}`);
  assert.equal(absolute.providerInstallation[0].path, absoluteMirror);
  const missingVariablePath = await load('plugin_cache_dir = "$TERRAFORM_CLI_CONFIG_COVERAGE_MISSING"');
  assert.equal(missingVariablePath.pluginCacheDirectory, directory);
  assert.throws(() => normalizeProviderPattern('one/two/three/four'), /two or three path segments/);
});

test('loads credential files, honors environment credentials, and reports file failures', async (t) => {
  const { directory, filename } = await isolatedHome(t, 'credentials "manual.test" { token = "manual-token" }');
  const credentialFile = credentialsFilePath();
  await mkdir(join(directory, '.terraform.d'), { recursive: true });
  await writeFile(credentialFile, JSON.stringify({ credentials: {
    'FILE.test': { token: 'file-token' },
    'empty.test': { token: '' },
    'ignored.test': null,
  } }));
  let configuration = await loadTerraformCliConfiguration(directory, directory);
  assert.equal(configuration.credentials.get('file.test'), 'file-token');
  assert.equal(configuration.credentials.get('manual.test'), 'manual-token');
  assert.deepEqual(await terraformCredentialHosts(), ['file.test']);
  process.env.TF_TOKEN_example_test = 'environment-token';
  process.env.TF_TOKEN_example__test = 'hyphen-token';
  assert.equal(await credentialForHost(configuration, 'EXAMPLE.TEST'), 'environment-token');
  assert.equal(await credentialForHost(configuration, 'example-test'), 'hyphen-token');
  assert.equal(await credentialForHost(configuration, 'manual.test'), 'manual-token');
  assert.equal(await credentialForHost(configuration, 'unknown.test'), undefined);

  await writeFile(credentialFile, '{');
  await assert.rejects(loadTerraformCliConfiguration(directory, directory), /Unable to load Terraform credentials/);
  await writeFile(credentialFile, JSON.stringify({ credentials: [] }));
  await assert.rejects(loadTerraformCliConfiguration(directory, directory), /Unable to load Terraform credentials/);
  await writeFile(credentialFile, JSON.stringify({ credentials: { 'file.test': { token: 'file-token' } } }));

  await rm(filename);
  await assert.rejects(loadTerraformCliConfiguration(directory, directory), /ENOENT/);
  const previousConfig = process.env.TF_CLI_CONFIG_FILE;
  delete process.env.TF_CLI_CONFIG_FILE;
  try {
    const defaultConfig = await loadTerraformCliConfiguration(directory, directory);
    assert.deepEqual(defaultConfig.impliedFilesystemMirrors, []);
  } finally {
    if (previousConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousConfig;
  }
});

test('covers credential helper lookup, JSON handling, and process errors', async (t) => {
  const { directory } = await isolatedHome(t, 'credentials_helper "fixture" { args = ["--mode", "read"] }');
  const pluginDirectory = join(directory, '.terraform.d', 'plugins');
  await mkdir(pluginDirectory, { recursive: true });
  const helper = join(pluginDirectory, 'terraform-credentials-fixture');
  const configuration = await loadTerraformCliConfiguration(directory, directory);

  await assert.rejects(findCredentialHelper('missing'), /was not found/);
  await writeFile(helper, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ token: "helper-token" }));\n');
  await chmod(helper, 0o755);
  assert.equal(await findCredentialHelper('fixture'), helper);
  assert.equal(await credentialFromHelper(configuration, 'example.test'), 'helper-token');

  await writeFile(helper, '#!/usr/bin/env node\nprocess.stdout.write("{}");\n');
  assert.equal(await credentialFromHelper(configuration, 'example.test'), undefined);
  await writeFile(helper, '#!/usr/bin/env node\nprocess.stdout.write("[]");\n');
  await assert.rejects(credentialFromHelper(configuration, 'example.test'), /invalid response/);
  await writeFile(helper, '#!/usr/bin/env node\nprocess.stdout.write("{");\n');
  await assert.rejects(credentialFromHelper(configuration, 'example.test'), /invalid JSON/);
  await writeFile(helper, '#!/usr/bin/env node\nprocess.exit(2);\n');
  await assert.rejects(credentialFromHelper(configuration, 'example.test'), /exited unsuccessfully/);

  assert.equal(await runCredentialHelper(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(0, "utf8"))'], 'fixture-input'), 'fixture-input');
  await assert.rejects(runCredentialHelper(join(directory, 'missing-helper'), []), /Unable to start/);
  await assert.rejects(runCredentialHelper(process.execPath, ['-e', 'process.stdout.write("x".repeat(1024 * 1024 + 1))']), /exceeded 1 MiB/);
  assert.equal(homedir(), directory);
});

test('resolves Windows Terraform CLI paths and helper architecture', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-cli-config-windows-'));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const pluginDirectory = join(directory, 'terraform.d', 'plugins', 'windows_386');
  await mkdir(pluginDirectory, { recursive: true });
  await mkdir(join(directory, 'HashiCorp', 'Terraform', 'plugins'), { recursive: true });
  await writeFile(join(pluginDirectory, 'terraform-credentials-fixture.exe'), 'fixture');

  const environmentNames = ['APPDATA', 'HOME', 'USERPROFILE', 'TF_CLI_CONFIG_FILE'];
  const previousEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]));
  const originalPlatform = os.platform;
  const originalArchitecture = os.arch;
  try {
    os.platform = () => 'win32';
    os.arch = () => 'ia32';
    syncBuiltinESMExports();
    process.env.APPDATA = directory;
    process.env.HOME = directory;
    process.env.USERPROFILE = directory;
    delete process.env.TF_CLI_CONFIG_FILE;

    const configuration = await loadTerraformCliConfiguration(directory, directory);
    const helper = await findCredentialHelper('fixture');
    assert.equal(credentialsFilePath(), join(directory, 'terraform.d', 'credentials.tfrc.json'));
    assert.deepEqual(configuration.impliedFilesystemMirrors, [
      join(directory, 'terraform.d', 'plugins'),
      join(directory, 'HashiCorp', 'Terraform', 'plugins'),
    ]);
    assert.equal(helper, join(pluginDirectory, 'terraform-credentials-fixture.exe'));

    delete process.env.APPDATA;
    await writeFile(join(directory, 'terraform.rc'), '');
    const mirrorFallback = await loadTerraformCliConfiguration(directory, directory);
    assert.deepEqual(mirrorFallback.impliedFilesystemMirrors, [
      join(directory, 'terraform.d', 'plugins'),
      join(directory, 'HashiCorp', 'Terraform', 'plugins'),
    ]);
    assert.equal(await findCredentialHelper('fixture'), join(pluginDirectory, 'terraform-credentials-fixture.exe'));
    await writeFile(join(directory, 'terraform.rc'), 'provider_installation {\n  direct {}\n}\n');
    const fallbackConfiguration = await loadTerraformCliConfiguration(directory, directory);
    assert.equal(fallbackConfiguration.providerInstallation[0].kind, 'direct');
    assert.equal(credentialsFilePath(), join(directory, 'terraform.d', 'credentials.tfrc.json'));
  } finally {
    os.platform = originalPlatform;
    os.arch = originalArchitecture;
    syncBuiltinESMExports();
    for (const [name, value] of previousEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('rethrows provider mirror filesystem errors that are not missing paths', { skip: process.platform === 'win32' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-cli-config-mirror-errors-'));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'terraform.d'));
  await symlink('plugins', join(directory, 'terraform.d', 'plugins'));
  const environmentNames = ['HOME', 'USERPROFILE', 'APPDATA', 'TF_CLI_CONFIG_FILE'];
  const previousEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]));
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.APPDATA = directory;
  delete process.env.TF_CLI_CONFIG_FILE;
  try {
    await assert.rejects(loadTerraformCliConfiguration(directory, directory), (error) => error?.code === 'ELOOP');
  } finally {
    for (const [name, value] of previousEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('resolves macOS and XDG provider mirror paths', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-cli-config-mirrors-'));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const macHomePlugin = join(directory, '.terraform.d', 'plugins');
  const macSecondPlugin = join(directory, 'Library', 'Application Support', 'io.terraform', 'plugins');
  await mkdir(join(macHomePlugin, 'darwin_arm64'), { recursive: true });
  await mkdir(macSecondPlugin, { recursive: true });
  const macHelper = join(macHomePlugin, 'darwin_arm64', 'terraform-credentials-fixture');
  await writeFile(macHelper, 'fixture');
  await chmod(macHelper, 0o755);

  const environmentNames = ['APPDATA', 'HOME', 'USERPROFILE', 'TF_CLI_CONFIG_FILE', 'XDG_DATA_HOME'];
  const previousEnvironment = new Map(environmentNames.map((name) => [name, process.env[name]]));
  const originalPlatform = os.platform;
  const originalArchitecture = os.arch;
  try {
    process.env.APPDATA = directory;
    process.env.HOME = directory;
    process.env.USERPROFILE = directory;
    delete process.env.TF_CLI_CONFIG_FILE;
    delete process.env.XDG_DATA_HOME;

    os.platform = () => 'darwin';
    os.arch = () => 'arm64';
    syncBuiltinESMExports();
    const macConfiguration = await loadTerraformCliConfiguration(directory, directory);
    assert.deepEqual(macConfiguration.impliedFilesystemMirrors, [macHomePlugin, macSecondPlugin]);
    assert.equal(await findCredentialHelper('fixture'), join(macHomePlugin, 'darwin_arm64', 'terraform-credentials-fixture'));

    os.platform = () => 'linux';
    os.arch = originalArchitecture;
    syncBuiltinESMExports();
    const xdgPlugin = join(directory, 'xdg', 'terraform', 'plugins');
    await mkdir(xdgPlugin, { recursive: true });
    process.env.XDG_DATA_HOME = join(directory, 'xdg');
    const xdgConfiguration = await loadTerraformCliConfiguration(directory, directory);
    assert.deepEqual(xdgConfiguration.impliedFilesystemMirrors, [macHomePlugin, xdgPlugin]);
  } finally {
    os.platform = originalPlatform;
    os.arch = originalArchitecture;
    syncBuiltinESMExports();
    for (const [name, value] of previousEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
