import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  credentialForHost,
  credentialFromHelper,
  credentialsFilePath,
  findCredentialHelper,
  loadTerraformCliConfiguration,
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
  const grouped = await load('plugin_cache_dir = ("cache")');
  assert.equal(grouped.pluginCacheDirectory, join(directory, 'cache'));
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
