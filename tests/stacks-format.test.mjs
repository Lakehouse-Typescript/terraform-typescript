import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function run(args, cwd, input) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, input, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'terraform-stacks-fmt-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('formats only component and deployment files, including nested directories on request', (t) => {
  const path = directory(t);
  for (const subdir of ['nested', '.terraform', '.git']) mkdirSync(join(path, subdir));
  const files = ['main.tfcomponent.hcl', 'main.tfdeploy.hcl', 'main.tf', 'main.tfcomponent.json',
    'nested/child.tfcomponent.hcl', '.terraform/ignored.tfdeploy.hcl', '.git/ignored.tfcomponent.hcl'];
  for (const file of files) writeFileSync(join(path, file), 'value=1\n');

  assert.deepEqual(run(['stacks', 'fmt'], path), {
    status: 0, stdout: 'main.tfcomponent.hcl\nmain.tfdeploy.hcl\n', stderr: '',
  });
  assert.equal(readFileSync(join(path, 'main.tfcomponent.hcl'), 'utf8'), 'value = 1\n');
  assert.equal(readFileSync(join(path, 'main.tf'), 'utf8'), 'value=1\n');
  assert.deepEqual(run(['stacks', 'fmt', '-recursive'], path), {
    status: 0, stdout: 'nested/child.tfcomponent.hcl\n', stderr: '',
  });
  for (const file of ['.terraform/ignored.tfdeploy.hcl', '.git/ignored.tfcomponent.hcl']) {
    assert.equal(readFileSync(join(path, file), 'utf8'), 'value=1\n');
  }
});

test('checks, diffs, and formats standard input without writing files', (t) => {
  const path = directory(t);
  writeFileSync(join(path, 'main.tfcomponent.hcl'), 'component "x" {\nsource="./module"\n}\n');
  const result = run(['stacks', 'fmt', '-check', '-diff'], path);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /^main\.tfcomponent\.hcl\n--- old\/main\.tfcomponent\.hcl\n/u);
  assert.equal(result.stderr, '');
  assert.equal(readFileSync(join(path, 'main.tfcomponent.hcl'), 'utf8'), 'component "x" {\nsource="./module"\n}\n');
  assert.deepEqual(run(['stacks', 'fmt', '-'], path, 'x=1\n'), { status: 0, stdout: 'x = 1\n', stderr: '' });
  assert.deepEqual(run(['stacks', 'fmt', '-check', '-'], path, 'x=1\n'), { status: 3, stdout: '', stderr: '' });
  assert.deepEqual(run(['stacks', 'fmt', '-list=false', '-write=false'], path), { status: 0, stdout: '', stderr: '' });
});

test('supports the stacks working directory and reports invalid targets', (t) => {
  const path = directory(t);
  mkdirSync(join(path, 'stack'));
  writeFileSync(join(path, 'stack', 'main.tfdeploy.hcl'), 'inputs={}\n');
  writeFileSync(join(path, 'other.tf'), 'x=1\n');
  assert.deepEqual(run(['stacks', '-chdir=stack', 'fmt'], path), {
    status: 0, stdout: 'main.tfdeploy.hcl\n', stderr: '',
  });
  assert.equal(readFileSync(join(path, 'stack', 'main.tfdeploy.hcl'), 'utf8'), 'inputs = {}\n');
  const invalid = run(['stacks', 'fmt', 'other.tf'], path);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /\.tfcomponent\.hcl or \.tfdeploy\.hcl/u);
  assert.match(run(['stacks', 'fmt', '-usage'], path).stdout, /Terraform Stacks/u);
});

test('formats stack syntax like Terraform HCL', { skip: !reference }, () => {
  const sources = [
    'component "web" {\nsource="./web"\ninputs={region=var.region}\n}\n',
    'deployment "dev" {\ninputs={region="eu-central-1"}\n}\n',
    'required_providers {\nexample={source="acme/example",version="1.0.0"}\n}\n',
  ];
  for (const source of sources) {
    const expected = spawnSync(reference, ['fmt', '-no-color', '-'], { input: source, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(expected.error);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(run(['stacks', 'fmt', '-'], undefined, source), {
      status: 0, stdout: expected.stdout, stderr: '',
    });
  }
});
