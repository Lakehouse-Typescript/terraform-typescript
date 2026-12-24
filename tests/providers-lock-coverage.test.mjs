import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { providersLockCommand } from '../dist/providers/lock.js';

function withRoot(t, prefix = 'terraform-providers-lock-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const original = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function captureOutput(t) {
  const output = { stdout: '', stderr: '' };
  const originalOut = process.stdout.write;
  const originalError = process.stderr.write;
  process.stdout.write = (value) => { output.stdout += String(value); return true; };
  process.stderr.write = (value) => { output.stderr += String(value); return true; };
  t.after(() => {
    process.stdout.write = originalOut;
    process.stderr.write = originalError;
  });
  return output;
}

test('covers providers lock options, configuration loading, and help', async (t) => {
  const output = captureOutput(t);
  const root = withRoot(t);
  writeFileSync(join(root, 'main.tf'), 'this is invalid {');
  assert.equal(await providersLockCommand(['--help'], root), 0);
  assert.match(output.stdout, /Usage: terraform-ts providers lock/);
  assert.equal(output.stderr, '');
  const cases = [
    [['-platform'], /requires an OS_ARCH value/],
    [['-platform='], /OS_ARCH format/],
    [['-platform=bad'], /OS_ARCH format/],
    [['-fs-mirror'], /requires a directory/],
    [['-fs-mirror='], /requires a directory/],
    [['-net-mirror'], /requires a URL/],
    [['-net-mirror=not a URL'], /is invalid/],
    [['-net-mirror=http://mirror.example.test'], /requires an HTTPS base URL/],
    [['-net-mirror=https://user:secret@mirror.example.test'], /without embedded credentials/],
    [['-net-mirror=https://mirror.example.test/?channel=stable'], /without embedded credentials/],
    [['-net-mirror=https://mirror.example.test/#latest'], /without embedded credentials/],
    [['-fs-mirror=packages', '-net-mirror=https://mirror.example.test'], /cannot be used together/],
    [['-enable-plugin-cache=maybe'], /accepts true or false/],
    [['-test-directory'], /requires a directory/],
    [['-test-directory='], /requires a directory/],
    [['-var'], /requires a name=value assignment/],
    [['-var=x'], /expected name=value/],
    [['-var-file'], /requires a path/],
    [['-var-file='], /requires a path/],
    [['-unknown-option'], /is not supported by providers lock/],
  ];
  for (const [args, expected] of cases) {
    const before = output.stderr.length;
    assert.equal(await providersLockCommand(args, root), 1, args.join(' '));
    assert.match(output.stderr.slice(before), expected, args.join(' '));
  }

  writeFileSync(join(root, 'main.tf'), 'terraform {}\n');
  writeFileSync(join(root, 'vars.tfvars'), 'region = "west"\n');
  const status = await providersLockCommand([
    '-platform', 'LINUX_AMD64', '-platform=linux_amd64', '-platform=darwin_arm64',
    '-fs-mirror', 'packages', '-fs-mirror=packages', '-enable-plugin-cache', '-enable-plugin-cache=true', '-enable-plugin-cache=false',
    '-test-directory=tests', '-test-directory', 'other-tests',
    '-var', 'region=east', '-var=zone=one', '-var-file', 'vars.tfvars', '-var-file=vars.tfvars',
    '-no-color', '-input=false', '-input=true',
  ], root);
  assert.equal(status, 0, output.stderr);
  assert.match(output.stdout, /Locked 0 providers across 0 platform packages/);

  output.stdout = '';
  assert.equal(await providersLockCommand(['-net-mirror', 'https://mirror.example.test/base'], root), 0, output.stderr);
  assert.match(output.stdout, /Locked 0 providers across 0 platform packages/);

  output.stdout = '';
  assert.equal(await providersLockCommand(['-net-mirror=https://mirror.example.test/base/'], root), 0, output.stderr);
  assert.match(output.stdout, /Locked 0 providers across 0 platform packages/);

  output.stdout = '';
  assert.equal(await providersLockCommand(['--'], root), 0, output.stderr);
  assert.match(output.stdout, /Locked 0 providers across 0 platform packages/);

  output.stdout = '';
  const missingProviderStatus = await providersLockCommand(['--', 'example/demo'], root);
  assert.equal(missingProviderStatus, 1);
  assert.match(output.stderr, /not required by the current configuration/);

  writeFileSync(join(root, 'main.tf'), 'terraform { invalid');
  const before = output.stderr.length;
  assert.equal(await providersLockCommand(['-var-file=missing.tfvars'], root), 1);
  assert.match(output.stderr.slice(before), /Error|Invalid|Expected/);
  assert.doesNotMatch(output.stderr.slice(before), /missing\.tfvars/);

  output.stdout = '';
  output.stderr = '';
  const mirrorRoot = mkdtempSync(join(tmpdir(), 'terraform-providers-lock-mirror-'));
  const previousDirectory = process.cwd();
  t.after(() => rmSync(mirrorRoot, { recursive: true, force: true }));
  process.chdir(mirrorRoot);
  try {
    writeFileSync(join(mirrorRoot, 'main.tf'), `terraform {
  required_providers {
    example = {
      source = "example/example"
      version = "0.1.0"
    }
  }
}
`);
    const operatingSystem = platform() === 'win32' ? 'windows' : platform();
    const architecture = arch() === 'x64' ? 'amd64' : arch() === 'ia32' ? '386' : arch();
    const directory = join(mirrorRoot, 'packages', 'registry.terraform.io', 'example', 'example', '0.1.0', `${operatingSystem}_${architecture}`);
    mkdirSync(directory, { recursive: true });
    const executable = join(directory, `terraform-provider-example_v0.1.0${operatingSystem === 'windows' ? '.exe' : ''}`);
    writeFileSync(executable, 'provider package fixture');
    if (process.platform !== 'win32') chmodSync(executable, 0o755);

    const status = await providersLockCommand([
      '-fs-mirror=packages',
      `-platform=${operatingSystem}_${architecture}`,
      'example/example',
    ], mirrorRoot);

    assert.equal(status, 0, output.stderr);
    assert.match(output.stdout, /Locked 1 provider across 1 platform package/);
    assert.match(readFileSync(join(mirrorRoot, '.terraform.lock.hcl'), 'utf8'), /example\/example/u);

    const capturedWrite = process.stdout.write;
    process.stdout.write = () => { throw 'lock output stream failed'; };
    try {
      assert.equal(await providersLockCommand(['--help'], mirrorRoot), 1);
      assert.match(output.stderr, /Error locking providers: lock output stream failed/u);
    } finally {
      process.stdout.write = capturedWrite;
    }
  } finally {
    process.chdir(previousDirectory);
  }
});
