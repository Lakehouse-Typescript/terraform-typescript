import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { formatCompactWarnings } from '../dist/hcl/diagnostic.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const reference = process.env.TERRAFORM_REFERENCE;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-compact-warnings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), `variable "value" { default = "ok" }
check "one" {
  assert {
    condition = var.value == "bad"
    error_message = "First failed."
  }
}
check "two" {
  assert {
    condition = var.value == "bad"
    error_message = "Second failed."
  }
}
output "value" { value = var.value }
`);
  return directory;
}

function run(directory, args, native = false) {
  const result = spawnSync(native ? reference : process.execPath, native ? args : [cli, ...args], {
    cwd: directory, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1', NO_COLOR: '1' },
  });
  assert.ifError(result.error);
  return result;
}

test('compacts planning warnings and preserves full JSON diagnostics', (t) => {
  const directory = fixture(t);
  const compact = run(directory, ['plan', '-compact-warnings']);
  assert.equal(compact.status, 0, compact.stderr);
  assert.match(compact.stdout, /Warnings:\n\n- Check block assertion failed\n  on main\.tf line 4\n- Check block assertion failed\n  on main\.tf line 10/);
  assert.match(compact.stdout, /without -compact-warnings/);
  assert.doesNotMatch(compact.stdout, /First failed\.|Second failed\./);
  const plain = run(directory, ['plan']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /First failed\./);
  const json = run(directory, ['plan', '-json', '-compact-warnings']);
  assert.equal(json.status, 0, json.stderr);
  const warnings = json.stdout.trim().split('\n').map(JSON.parse).filter((event) => event.type === 'diagnostic');
  assert.deepEqual(warnings.map((event) => event.diagnostic.detail), ['First failed.', 'Second failed.']);
  for (const flag of ['-compact-warnings=false', '-compact-warnings=true', '-compact-warnings=invalid']) {
    assert.equal(run(directory, ['plan', flag]).status, 1);
  }
});

test('compacts apply warnings and retains errors in full', (t) => {
  const directory = fixture(t);
  const applied = run(directory, ['apply', '-auto-approve', '-compact-warnings']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.match(applied.stdout, /Warnings:\n\n- Check block assertion failed/);
  assert.doesNotMatch(applied.stdout, /First failed\.|Second failed\./);
  const diagnostics = [{ severity: 'warning', summary: 'A warning', detail: 'Warning detail' },
    { severity: 'error', summary: 'An error', detail: 'Error detail' }];
  assert.equal(formatCompactWarnings(diagnostics), undefined);
  assert.equal(formatCompactWarnings([]), undefined);
  assert.equal(formatCompactWarnings([{
    severity: 'warning', summary: 'Located warning',
    range: { filename: 'main.tf', start: { line: 8, column: 3 }, end: { line: 8, column: 9 } },
  }]), 'Warnings:\n\n- Located warning\n  on main.tf line 8\n\nTo see the full warning notes, run Terraform without -compact-warnings.');
  assert.match(formatCompactWarnings([{ severity: 'warning', summary: 'Unlocated warning' }]),
    /- Unlocated warning\n\nTo see the full warning notes/u);
});

test('compacts warnings when applying a saved plan', (t) => {
  const directory = fixture(t);
  const planned = run(directory, ['plan', '-out=plan']);
  assert.equal(planned.status, 0, planned.stderr + planned.stdout);
  const applied = run(directory, ['apply', '-compact-warnings', 'plan']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.match(applied.stdout, /Warnings:\n\n- Check block assertion failed/);
  assert.doesNotMatch(applied.stdout, /First failed\.|Second failed\./);
});

test('accepts Terraform boolean option values', (t) => {
  const directory = fixture(t);
  const planned = run(directory, ['plan', '-input=1', '-refresh=TRUE', '-lock=0', '-destroy=0',
    '-minimal-refresh=0', '-detailed-exitcode=0', '-refresh-only=0', '-json=0']);
  assert.equal(planned.status, 0, planned.stderr + planned.stdout);
  assert.equal(run(directory, ['plan', '-input=invalid']).status, 1);
  assert.equal(run(directory, ['plan', '-auto-approve=false']).status, 1);
  const applied = run(directory, ['apply', '-input=false', '-auto-approve=1']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
});

test('uses JSON diagnostics for enabled boolean spellings when parsing fails', (t) => {
  const directory = fixture(t);
  for (const command of ['plan', 'apply']) {
    for (const flag of ['-json=1', '-json=TRUE', '-json=True']) {
      const result = run(directory, [command, flag, '-input=invalid']);
      assert.equal(result.status, 1);
      const events = result.stdout.trim().split('\n').map(JSON.parse);
      assert.equal(events[0].type, 'version');
      assert.ok(events.some((event) => event.type === 'diagnostic' && event.diagnostic.severity === 'error'));
      assert.equal(result.stderr, '');
    }
    const disabled = run(directory, [command, '-json=0', '-input=invalid']);
    assert.equal(disabled.status, 1);
    assert.equal(disabled.stdout, '');
    assert.match(disabled.stderr, /accepts true or false/);
  }
});

test('matches Terraform compact warning locations', { skip: !reference }, (t) => {
  const directory = fixture(t);
  const args = ['plan', '-no-color', '-compact-warnings'];
  const section = (output) => output.match(/Warnings:\n\n[\s\S]*?without -compact-warnings\./u)?.[0];
  const native = run(directory, args, true);
  const current = run(directory, args);
  assert.equal(native.status, 0, native.stderr);
  assert.equal(current.status, 0, current.stderr);
  assert.ok(section(native.stdout));
  assert.equal(section(current.stdout), section(native.stdout));
});
