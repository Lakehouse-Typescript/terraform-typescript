import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatHumanPlanDetails } from '../dist/operations/plan-human-output.js';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

test('formats changes with nested masks, unknowns, and precise numbers', () => {
  const details = formatHumanPlanDetails(`[
    {"address":"example_item.test","change":{
      "actions":["update"],
      "before":{"config":{"password":"old-secret","count":123456789012345678901234567890}},
      "after":{"config":{"password":"new-secret","count":123456789012345678901234567891}},
      "after_unknown":{"future":true},
      "before_sensitive":{"config":{"password":true}},
      "after_sensitive":{"config":{"password":true}}
    }},
    {"address":"example_item.old","deposed":"1234","change":{
      "actions":["delete"],"before":{"token":"old-token"},"after":null,
      "before_sensitive":{"token":true},"after_sensitive":false
    }}
  ]`, `{
    "secret":{"actions":["update"],"before":"old-output","after":"new-output","before_sensitive":true,"after_sensitive":true},
    "pending":{"actions":["create"],"before":null,"after_unknown":true,"after_sensitive":false},
    "unchanged":{"actions":["no-op"],"before":"same","after":"same"}
  }`);
  const text = [...details.resources.values()].flat().concat(details.outputs).join('\n');
  assert.match(text, /123456789012345678901234567890/);
  assert.match(text, /123456789012345678901234567891/);
  assert.match(text, /future\s*= null -> \(known after apply\)/);
  assert.match(text, /password = \(sensitive value\)/);
  assert.match(text, /secret = \(sensitive value\)/);
  assert.match(text, /pending = \(known after apply\)/);
  assert.doesNotMatch(text, /old-secret|new-secret|old-token|old-output|new-output|unchanged/);
  assert.ok(details.resources.has('example_item.old#1234'));
});

test('renders changed set blocks as removals and additions with their contents hidden', () => {
  const child = { attributes: new Map(), nestedBlocks: new Map() };
  const schema = { attributes: new Map(), nestedBlocks: new Map([['tags', { mode: 'set', schema: child }]]) };
  const schemas = new Map([['example/example', { resources: new Map([['example_item', schema]]) }]]);
  const details = formatHumanPlanDetails(JSON.stringify([{
    address: 'example_item.test', type: 'example_item', name: 'test', mode: 'managed', provider_name: 'example/example',
    change: { actions: ['update'], before: { tags: [{ value: 'old-secret', plain: 'old-public' }] },
      after: { tags: [{ value: 'new-secret', plain: 'new-public' }] }, before_sensitive: { tags: true }, after_sensitive: { tags: true } },
  }]), '{}', schemas);
  const output = details.resources.get('example_item.test').join('\n');
  assert.match(output, /- tags \{/);
  assert.match(output, /\+ tags \{/);
  assert.doesNotMatch(output, /old-secret|new-secret|old-public|new-public/);
});

test('shows resource and output changes in plans and saved plans', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-human-plan-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const run = (args, reference = false) => {
    const result = spawnSync(reference ? process.env.TERRAFORM_REFERENCE : process.execPath,
      reference ? args : [cli, ...args], {
        cwd: directory, encoding: 'utf8', timeout: 90_000,
        env: { ...process.env, CHECKPOINT_DISABLE: '1', TF_IN_AUTOMATION: '1', NO_COLOR: '1' },
      });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const configure = (value) => writeFileSync(join(directory, 'main.tf'), `
variable "secret" {
  default = "private-value"
  sensitive = true
}
resource "terraform_data" "item" {
  input = { name = "${value}", count = 123456789012345678901234567890 }
  store {
    input = var.secret
    sensitive = true
  }
}
output "name" { value = terraform_data.item.output.name }
output "secret" {
  value = terraform_data.item.store.sensitive_output
  sensitive = true
}
`);
  configure('first');
  const create = run(['plan', '-out=plan']);
  assert.match(create, /input\s*= \{/);
  assert.match(create, /\(known after apply\)/);
  assert.match(create, /secret = \(sensitive value\)/);
  assert.doesNotMatch(create, /private-value/);
  assert.equal(run(['show', 'plan']), create.split('Saved the plan to:')[0]);
  run(['apply', '-auto-approve', 'plan']);
  for (const args of [['show'], ['state', 'show', 'terraform_data.item']]) {
    const state = run(args);
    assert.match(state, /123456789012345678901234567890/);
    assert.doesNotMatch(state, /private-value/);
    if (process.env.TERRAFORM_REFERENCE) assert.equal(state, run(args, true));
  }
  configure('second');
  const update = run(['plan', '-out=plan']);
  assert.match(update, /"first" -> \(known after apply\)|"first" ->/);
  assert.match(update, /123456789012345678901234567890/);
  assert.doesNotMatch(update, /private-value/);
  assert.equal(run(['show', 'plan']), update.split('Saved the plan to:')[0]);
  const destroy = run(['plan', '-destroy']);
  assert.match(destroy, /will be destroyed/);
  assert.doesNotMatch(destroy, /private-value/);
  if (process.env.TERRAFORM_REFERENCE) {
    run(['plan', '-out=reference-plan'], true);
    const shown = run(['show', 'reference-plan']);
    assert.match(shown, /"first" ->/);
    assert.match(shown, /\(known after apply\)/);
    assert.doesNotMatch(shown, /private-value/);
  }
});
