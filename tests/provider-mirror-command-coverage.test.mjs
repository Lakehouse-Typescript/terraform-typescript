import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signRegistryManifest } from './fixtures/signed-registry.mjs';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { providersMirrorCommand } from '../dist/providers/mirror.js';

function runMirrorCommand(args, cwd, environment = {}) {
  const moduleUrl = new URL('../dist/providers/mirror.js', import.meta.url).href;
  const command = `import { providersMirrorCommand } from ${JSON.stringify(moduleUrl)}; process.exitCode = await providersMirrorCommand(process.argv.slice(1));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', command, '--', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...environment },
  });
  return {
    result: child.status ?? 1,
    output: `${child.stdout ?? ''}${child.stderr ?? ''}`,
  };
}

test('parses provider mirror options and displays help without a target', async () => {
  const help = runMirrorCommand([
    '--help',
    '-platform', 'linux_amd64',
    '-platform=darwin_arm64',
    '-platform=linux_amd64',
    '-lock-file', 'true',
    '-lock-file=false',
    '-var', 'name=value',
    '-var=region=west',
    '-var-file', 'one.tfvars',
    '-var-file=two.tfvars',
    '-no-color',
    '--',
    '-literal-target',
  ]);
  assert.equal(help.result, 0);
  assert.match(help.output, /Usage: terraform-ts providers mirror/);
  assert.equal(runMirrorCommand(['--help']).result, 0);
});

test('reports missing targets and invalid provider mirror options', async () => {
  const cases = [
    [[], /Usage: terraform-ts providers mirror/],
    [['one', 'two'], /Usage: terraform-ts providers mirror/],
    [['-platform'], /requires an OS_ARCH value/],
    [['-platform=linux-amd64'], /OS_ARCH format/],
    [['-lock-file'], /accepts true or false/],
    [['-lock-file=maybe'], /accepts true or false/],
    [['-var'], /requires a name=value assignment/],
    [['-var=missing-value'], /expected name=value/],
    [['-var-file'], /requires a path/],
    [['-var-file='], /requires a path/],
    [['-unknown', 'target'], /not supported by providers mirror/],
  ];
  for (const [args, expected] of cases) {
    const result = runMirrorCommand(args);
    assert.equal(result.result, 1, args.join(' '));
    assert.match(result.output, expected, args.join(' '));
  }
});

test('creates an empty mirror when the configuration declares no providers', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-empty-provider-mirror-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'terraform {}\n');
  const result = runMirrorCommand(['mirror'], directory);
  assert.equal(result.result, 0);
  assert.match(result.output, /Mirrored 0 provider packages for 0 providers/);
});

test('loads mirror variables and reports configuration diagnostics', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-mirror-variables-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), 'variable "name" { type = string }\n');
  writeFileSync(join(directory, 'vars.tfvars'), 'name = "from-file"\n');
  const mirrored = runMirrorCommand(['-var=name=from-cli', '-var-file=vars.tfvars', 'mirror'], directory);
  assert.equal(mirrored.result, 0, mirrored.output);
  assert.match(mirrored.output, /Mirrored 0 provider packages/);

  writeFileSync(join(directory, 'bad.tf'), 'resource "broken" {\n');
  const invalid = runMirrorCommand(['mirror'], directory);
  assert.equal(invalid.result, 1);
  assert.match(invalid.output, /Expected closing brace/);
});

test('mirrors a required provider using registry metadata and verified checksums', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-provider-mirror-command-copy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const operatingSystem = platform() === 'win32' ? 'windows' : platform();
  const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
  writeFileSync(join(directory, 'main.tf'), `terraform {
  required_providers {
    example = {
      source = "example/example"
      version = "0.1.0"
    }
  }
}
`);
  writeFileSync(join(directory, 'cli.tfrc'), '');
  const archive = writeZipArchive(new Map([
    [`terraform-provider-example_v0.1.0${operatingSystem === 'windows' ? '.exe' : ''}`, Buffer.from('provider package fixture')],
  ]));
  const checksum = createHash('sha256').update(archive).digest('hex');
  const manifest = `${checksum}  example.zip\n`;
  const signed = await signRegistryManifest(manifest);
  const signatureUrl = 'https://packages.example.test/checksums.sig';
  const sumsUrl = 'https://packages.example.test/checksums.txt';
  const archiveUrl = 'https://packages.example.test/example.zip';
  t.mock.method(globalThis, 'fetch', async (input) => {
    const address = new URL(input).href;
    if (address === 'https://registry.terraform.io/.well-known/terraform.json') {
      return Response.json({ 'providers.v1': '/v1/' });
    }
    if (address === 'https://registry.terraform.io/v1/example/example/versions') {
      return Response.json({ versions: [{
        version: '0.1.0',
        protocols: ['6.0'],
        platforms: [{ os: operatingSystem, arch: architecture }],
      }] });
    }
    if (address === `https://registry.terraform.io/v1/example/example/0.1.0/download/${operatingSystem}/${architecture}`) {
      return Response.json({
        filename: 'example.zip',
        download_url: archiveUrl,
        shasum: checksum,
        shasums_url: sumsUrl,
        shasums_signature_url: signatureUrl,
        signing_keys: { gpg_public_keys: [{ ascii_armor: signed.publicKey }] },
      });
    }
    if (address === archiveUrl) return new Response(archive);
    if (address === sumsUrl) return new Response(manifest);
    if (address === signatureUrl) return new Response(signed.signature);
    throw new Error(`Unexpected provider registry request ${address}`);
  });

  const previousDirectory = process.cwd();
  const previousCliConfig = process.env.TF_CLI_CONFIG_FILE;
  const originalStdoutWrite = process.stdout.write;
  let output = '';
  process.chdir(directory);
  process.env.TF_CLI_CONFIG_FILE = join(directory, 'cli.tfrc');
  process.stdout.write = (value) => { output += String(value); return true; };
  try {
    const status = await providersMirrorCommand([
      `-platform=${operatingSystem}_${architecture}`,
      '-lock-file=false',
      'output-mirror',
    ], directory);
    assert.equal(status, 0, output);
    assert.match(output, /Mirrored 1 provider package for 1 provider/);
    assert.equal(existsSync(join(directory, 'output-mirror', 'registry.terraform.io', 'example', 'example',
      `terraform-provider-example_0.1.0_${operatingSystem}_${architecture}.zip`)), true);

    const capturedWrite = process.stdout.write;
    const capturedErrorWrite = process.stderr.write;
    let errorOutput = '';
    process.stdout.write = () => { throw 'mirror output stream failed'; };
    process.stderr.write = (value) => { errorOutput += String(value); return true; };
    try {
      assert.equal(await providersMirrorCommand(['--help'], directory), 1);
      assert.match(errorOutput, /Error creating provider mirror: mirror output stream failed/u);
    } finally {
      process.stdout.write = capturedWrite;
      process.stderr.write = capturedErrorWrite;
    }
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.chdir(previousDirectory);
    if (previousCliConfig === undefined) delete process.env.TF_CLI_CONFIG_FILE;
    else process.env.TF_CLI_CONFIG_FILE = previousCliConfig;
  }
});
