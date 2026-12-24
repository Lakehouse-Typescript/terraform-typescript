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
    change: { actions: ['update'], before: { tags: [
      { value: 'old-secret', plain: 'old-public' }, { value: 'shared-secret', plain: 'shared-public' },
    ] }, after: { tags: [
      { value: 'new-secret', plain: 'new-public' }, { value: 'shared-secret', plain: 'shared-public' },
    ] }, before_sensitive: { tags: true }, after_sensitive: { tags: true } },
  }]), '{}', schemas);
  const output = details.resources.get('example_item.test').join('\n');
  assert.match(output, /- tags \{/);
  assert.match(output, /\+ tags \{/);
  assert.match(output, /1 unchanged block hidden/u);
  assert.doesNotMatch(output, /old-secret|new-secret|old-public|new-public/);
});

test('hides nested set contents when sensitivity comes from each element', () => {
  const child = { attributes: new Map(), nestedBlocks: new Map() };
  const schema = { attributes: new Map(), nestedBlocks: new Map([['tags', { mode: 'set', schema: child }]]) };
  const schemas = new Map([['example/example', { resources: new Map([['example_item', schema]]) }]]);
  const details = formatHumanPlanDetails(JSON.stringify([{
    address: 'example_item.test', type: 'example_item', name: 'test', mode: 'managed', provider_name: 'example/example',
    change: {
      actions: ['update'],
      before: { tags: [{ value: 'before' }] }, after: { tags: [{ value: 'after' }] },
      before_sensitive: { tags: [{ value: false }] }, after_sensitive: { tags: [{ value: true }] },
    },
  }]), '{}', schemas);
  assert.match(details.resources.get('example_item.test').join('\n'), /contents will not be displayed/u);
});

test('formats provider blocks, lifecycle markers, hidden values, and JSON output shapes', () => {
  const emptySchema = { attributes: new Map(), nestedBlocks: new Map() };
  const resourceSchema = {
    attributes: new Map([
      ['id', { writeOnly: false, sensitive: false }],
      ['optional', { writeOnly: false, sensitive: false }],
      ['plain_one', { writeOnly: false, sensitive: false }],
      ['plain_two', { writeOnly: false, sensitive: false }],
      ['token', { writeOnly: true, sensitive: true }],
    ]),
    nestedBlocks: new Map([
      ['groups', { mode: 'map', schema: emptySchema }],
      ['items', { mode: 'list', schema: emptySchema }],
      ['pending', { mode: 'single', schema: emptySchema }],
      ['new_groups', { mode: 'map', schema: emptySchema }],
    ]),
  };
  const dataSchema = { attributes: new Map([['id', { writeOnly: false, sensitive: false }]]), nestedBlocks: new Map() };
  const schemas = new Map([['example/example', {
    resources: new Map([['example_item', resourceSchema]]),
    dataSources: new Map([['example_lookup', dataSchema]]),
  }]]);
  const details = formatHumanPlanDetails(JSON.stringify([
    { address: 'missing.change' },
    { change: { actions: ['create'], after: {} } },
    { address: 'skip.no-actions', change: {} },
    { address: 'skip.empty', change: { actions: [7], before: null, after: null } },
    { address: 'skip.no-op', change: { actions: ['no-op'], before: null, after: null } },
    { address: 'generic.read', change: { actions: ['read'], before: null, after: { 'quoted name': 'read', count: 1 } } },
    { address: 'generic.update', change: { actions: ['update'], before: { count: 1, stable: 'same' }, after: { count: 1, stable: 'same' } } },
    { address: 'generic.kind-change', change: { actions: ['update'], before: { value: 1 }, after: { value: '1' } } },
    { address: 'generic.delete', change: { actions: ['delete'], before: { absent: null, stable: 'old' }, after: null } },
    { address: 'generic.create-unknown', change: { actions: ['create'], before: { value: 'prior' }, after: { value: null }, after_unknown: { value: true } } },
    { address: 'generic.create-null', change: { actions: ['create'], before: { value: 'prior' }, after: { value: null } } },
    { address: 'generic.incomplete-type', name: 'incomplete', mode: 'managed', provider_name: 'example/example',
      change: { actions: ['create'], before: null, after: { value: 'shown' } } },
    {
      address: 'example_item.created', type: 'example_item', name: 'created', mode: 'managed', provider_name: 'example/example',
      change: { actions: ['create'], before: { optional: 'old' }, after: { id: 'created', optional: null, token: 'never display' } },
    },
    {
      address: 'example_item.updated', type: 'example_item', name: 'updated', mode: 'managed', provider_name: 'example/example',
      change: {
        actions: ['update'],
        before: { id: 'same', optional: null, plain_one: 'stable', plain_two: 'stable', token: 'old secret', groups: { east: {}, west: {} }, items: [{}], pending: null, new_groups: { east: { value: 'old' } } },
        after: { id: 'same', optional: null, plain_one: 'stable', plain_two: 'stable', token: 'new secret', groups: { east: {}, west: {} }, items: [], pending: null,
          new_groups: { east: { value: 'new' }, west: { value: 'added' } } },
        after_unknown: { pending: true },
      },
    },
    {
      address: 'example_item.one-unchanged', type: 'example_item', name: 'one-unchanged', mode: 'managed', provider_name: 'example/example',
      change: { actions: ['update'], before: { plain_one: 'same' }, after: { plain_one: 'same' } },
    },
    {
      address: 'example_item.deleted', type: 'example_item', name: 'deleted', mode: 'managed', provider_name: 'example/example',
      change: { actions: ['delete'], before: { optional: null }, after: { id: 'provider-supplied-after' } },
    },
    {
      address: 'terraform_data.item', type: 'terraform_data', name: 'item', mode: 'managed',
      change: { actions: ['create'], before: null, after: { input: 'data' } },
    },
    {
      address: 'data.example_lookup.read', type: 'example_lookup', name: 'read', mode: 'data', provider_name: 'example/example',
      change: { actions: ['read'], before: null, after: { id: 'read-id' } },
    },
    {
      address: 'data.terraform_remote_state.example', type: 'terraform_remote_state', name: 'example', mode: 'data',
      change: { actions: ['read'], before: null, after: { outputs: {} } },
    },
  ]), JSON.stringify({
    'a key': {
      actions: ['create'], before: null,
      after: { array: [1, true, null], empty: {}, enabled: false, nested: { value: 'shown' } },
    },
    removed: { actions: ['delete'], before: 'prior', after: null },
    'unknown object': { actions: ['create'], after: {}, after_unknown: { nested: { value: true } } },
    'unknown array': { actions: ['create'], after_unknown: [true] },
    'unknown array empty': { actions: ['create'], after_unknown: [] },
    'null with unknown object': { actions: ['create'], after: null, after_unknown: { nested: true } },
    'some actions': { actions: [7, 'delete'], before: 'previous', after: null },
    skipped: { actions: [] },
  }), schemas);

  assert.ok(details.resources.has('example_item.created'));
  assert.ok(details.resources.has('example_item.updated'));
  assert.ok(details.resources.has('data.example_lookup.read'));
  assert.ok(details.resources.get('example_item.updated').some((line) => line.includes('known after apply')));
  assert.ok(details.resources.get('example_item.updated').some((line) => line.includes('unchanged blocks hidden')));
  assert.ok(details.resources.get('example_item.updated').some((line) => line.includes('items {}')));
  assert.match(details.resources.get('example_item.created').join('\n'), /sensitive, write-only attribute/u);
  assert.doesNotMatch([...details.resources.values()].flat().join('\n'), /never display|old secret|new secret/u);
  assert.ok(details.outputs.some((line) => line.includes('"a key"')));
  assert.ok(details.outputs.some((line) => line.includes('known after apply')));
  assert.ok(details.outputs.some((line) => line.includes('removed')));

  assert.throws(() => formatHumanPlanDetails('{}', '{}'), /resource changes are invalid/u);
  assert.throws(() => formatHumanPlanDetails('[]', '[]'), /output changes are invalid/u);
  assert.throws(() => formatHumanPlanDetails('{', '{}'), /plan changes are invalid/u);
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
