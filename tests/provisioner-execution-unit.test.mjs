import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import {
  runPlainRemovedProvisioners,
  runRemovedProvisioners,
  runResourceProvisioners,
  terraformDataSelfValue,
  validateResourceProvisionerConfig,
} from '../dist/operations/provisioners.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue, stringType, stringValue, unknownValue } from '../dist/runtime/value.js';
import { parseStateFile } from '../dist/state/statefile.js';

function makeDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-provisioner-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function savedScope(value = objectValue(new Map())) {
  return encodeDynamicValue(value, dynamicType).msgpack.toString('base64');
}

function parseResource(source) {
  const parsed = parseHcl(source);
  assert.deepEqual(parsed.diagnostics, []);
  const resource = parsed.body.items.find((item) => item.kind === 'block' && item.type === 'resource');
  assert.ok(resource);
  return resource;
}

function resourceSource(provisionerBlocks, connection = '') {
  return `resource "terraform_data" "example" {\n${connection}\n${provisionerBlocks}\n}`;
}

function provisionerBlock(type, ...body) {
  return `provisioner ${JSON.stringify(type)} {\n${body.map((line) => `  ${line}`).join('\n')}\n}`;
}

function connectionBlock(...body) {
  return `connection {\n${body.map((line) => `  ${line}`).join('\n')}\n}`;
}

function localExec(command, options = {}) {
  const attributes = [
    `command = ${JSON.stringify(command)}`,
    `interpreter = [${JSON.stringify(process.execPath)}, "-e"]`,
    ...(options.workingDir ? [`working_dir = ${JSON.stringify(options.workingDir)}`] : []),
    ...(options.environment ? [`environment = ${options.environment}`] : []),
    ...(options.quiet !== undefined ? [`quiet = ${options.quiet}`] : []),
    ...(options.when ? [`when = ${JSON.stringify(options.when)}`] : []),
    ...(options.onFailure ? [`on_failure = ${JSON.stringify(options.onFailure)}`] : []),
  ];
  return `provisioner "local-exec" {\n${attributes.join('\n')}\n}`;
}

async function runResource(directory, source, when = 'create', self = objectValue(new Map())) {
  return runResourceProvisioners(
    { directory },
    parseResource(source),
    savedScope(),
    'terraform_data.example',
    self,
    when,
  );
}

function parsedState(resources = []) {
  const parsed = parseStateFile(JSON.stringify({
    version: 4,
    terraform_version: '1.17.3',
    serial: 0,
    lineage: 'provisioner-fixture',
    outputs: {},
    resources,
  }));
  assert.deepEqual(parsed.diagnostics, []);
  assert.ok(parsed.state);
  return parsed.state;
}

async function winrmFixture(t) {
  const commands = [];
  const actions = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const action = /<a:Action[^>]*>([^<]+)<\/a:Action>/.exec(body)?.[1] ?? '';
    actions.push(action);
    let result = '';
    if (action.endsWith('/Create')) result = '<rsp:ShellId>shell-1</rsp:ShellId>';
    else if (action.endsWith('/Command')) {
      const command = /<rsp:Command>([^<]+)<\/rsp:Command>/.exec(body)?.[1];
      const args = [...body.matchAll(/<rsp:Arguments>([^<]*)<\/rsp:Arguments>/g)].map((match) => match[1]);
      commands.push({ command, args });
      result = '<rsp:CommandId>command-1</rsp:CommandId>';
    } else if (action.endsWith('/Receive')) {
      result = '<rsp:CommandState State="http://example.test/Done"><rsp:ExitCode>0</rsp:ExitCode></rsp:CommandState>';
    }
    response.writeHead(200, { 'Content-Type': 'application/soap+xml' });
    response.end(`<response>${result}</response>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { commands, actions, port: server.address().port };
}

test('runs local-exec with its environment, working directory, interpreter and self value', async (t) => {
  const directory = makeDirectory(t);
  mkdirSync(join(directory, 'work'));
  const self = objectValue(new Map([['id', stringValue('self-value')]]));
  const command = "require('node:fs').writeFileSync('result.txt', process.env.FIXTURE_VALUE + ':${self.id}')";
  const provisioner = localExec(command, {
    workingDir: 'work',
    environment: '{ FIXTURE_VALUE = "from-environment" }',
    quiet: true,
  });

  await runResource(directory, resourceSource(provisioner), 'create', self);

  assert.equal(readFileSync(join(directory, 'work/result.txt'), 'utf8'), 'from-environment:self-value');
});

test('uses the default local shell and reports signal-terminated commands', { skip: process.platform === 'win32' }, async (t) => {
  const directory = makeDirectory(t);
  const output = join(directory, 'default-shell.txt');
  await runResource(directory, resourceSource(`provisioner "local-exec" {\n  command = ${JSON.stringify(`printf ready > ${output}`)}\n}`));
  assert.equal(readFileSync(output, 'utf8'), 'ready');

  const terminated = localExec("process.kill(process.pid, 'SIGTERM')", { quiet: true });
  await assert.rejects(
    runResource(directory, resourceSource(terminated)),
    /The local command ended after SIGTERM/u,
  );
});

test('uses the configured Windows command interpreter and argument form', async (t) => {
  const directory = makeDirectory(t);
  const received = join(directory, 'windows-shell-args.txt');
  const shell = join(directory, 'command-interpreter');
  writeFileSync(shell, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(received)}\n`, { mode: 0o755 });

  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const previousComSpec = process.env.ComSpec;
  Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
  process.env.ComSpec = shell;
  try {
    await runResource(directory, resourceSource('provisioner "local-exec" { command = "echo windows" }'));
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (previousComSpec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = previousComSpec;
  }

  assert.equal(readFileSync(received, 'utf8'), '/C\necho windows\n');

  Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
  delete process.env.ComSpec;
  try {
    await assert.rejects(
      runResource(directory, resourceSource('provisioner "local-exec" { command = "echo windows" }')),
      /cmd\.exe/u,
    );
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    if (previousComSpec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = previousComSpec;
  }
});

test('honors local-exec when and on_failure settings', async (t) => {
  const directory = makeDirectory(t);
  const output = join(directory, 'continued.txt');
  const failing = localExec('process.exit(7)', { quiet: true, onFailure: 'continue' });
  const succeeding = localExec(`require('node:fs').writeFileSync(${JSON.stringify(output)}, 'continued')`, { quiet: true });
  await runResource(directory, resourceSource(`${failing}\n${succeeding}`));
  assert.equal(readFileSync(output, 'utf8'), 'continued');

  const destroyOnly = localExec(`require('node:fs').writeFileSync(${JSON.stringify(output)}, 'destroyed')`, {
    quiet: true,
    when: 'destroy',
  });
  await runResource(directory, resourceSource(destroyOnly), 'create');
  assert.equal(readFileSync(output, 'utf8'), 'continued');
  await runResource(directory, resourceSource(destroyOnly), 'destroy');
  assert.equal(readFileSync(output, 'utf8'), 'destroyed');

  await assert.rejects(
    runResource(directory, resourceSource(localExec('process.exit(9)', { quiet: true, onFailure: 'fail' }))),
    /Resource local-exec provisioner for terraform_data\.example failed: The local command exited with status 9\./,
  );
});

test('requires known local-exec commands at execution time', async (t) => {
  const directory = makeDirectory(t);
  const missingCommand = parseResource(resourceSource('provisioner "local-exec" {}'));
  await assert.rejects(runResourceProvisioners(
    { directory }, missingCommand, savedScope(), 'terraform_data.example', objectValue(new Map()), 'create',
  ), /requires the "command" argument/u);

  const unknownCommand = parseResource(resourceSource('provisioner "local-exec" { command = var.command }'));
  const scope = savedScope(objectValue(new Map([['var', objectValue(new Map([['command', unknownValue(stringType)]]))]])));
  await assert.rejects(runResourceProvisioners(
    { directory }, unknownCommand, scope, 'terraform_data.example', objectValue(new Map()), 'create',
  ), /not known at apply time/u);
});

test('skips absent resource provisioners and rejects unavailable saved scopes', async (t) => {
  const directory = makeDirectory(t);
  const emptyResource = parseResource('resource "terraform_data" "example" { input = "value" }');
  await runResourceProvisioners({ directory }, undefined, undefined, 'terraform_data.example', objectValue(new Map()), 'create');
  await runResourceProvisioners({ directory }, emptyResource, undefined, 'terraform_data.example', objectValue(new Map()), 'create');

  const configured = parseResource(resourceSource(localExec('process.exit(0)', { quiet: true })));
  await assert.rejects(
    runResourceProvisioners({ directory }, configured, undefined, 'terraform_data.example', objectValue(new Map()), 'create'),
    /Saved expression scope for provisioners on terraform_data\.example is unavailable\./,
  );
  const invalid = savedScope(stringValue('not an object'));
  await assert.rejects(
    runResourceProvisioners({ directory }, configured, invalid, 'terraform_data.example', objectValue(new Map()), 'create'),
    /Saved expression scope for provisioners on terraform_data\.example is invalid\./,
  );
  await assert.rejects(runRemovedProvisioners({ removed_provisioners: [{
    address: 'terraform_data.removed',
    provisioners: [],
    scope: savedScope(stringValue('not an object')),
  }] }, 'terraform_data.removed', objectValue(new Map())),
  /Saved expression scope for removed provisioners on terraform_data\.removed is invalid\./);
});

test('rejects unsupported provisioners and invalid saved when values during execution', async (t) => {
  const directory = makeDirectory(t);
  const unsupported = parseResource(resourceSource(provisionerBlock('shell')));
  await assert.rejects(
    runResourceProvisioners({ directory }, unsupported, savedScope(), 'terraform_data.example', objectValue(new Map()), 'create'),
    /Unsupported resource provisioner type "shell"\./,
  );
  const invalidWhen = parseResource(resourceSource(localExec('process.exit(0)', { quiet: true, when: 'apply' })));
  await assert.rejects(
    runResourceProvisioners({ directory }, invalidWhen, savedScope(), 'terraform_data.example', objectValue(new Map()), 'create'),
    /Provisioner when must be create or destroy\./,
  );
});

test('validates resource provisioner types, arguments, uniqueness and connection placement', () => {
  const cases = [
    [resourceSource(provisionerBlock('shell')), /support the file, local-exec, and remote-exec types/],
    [resourceSource(provisionerBlock('local-exec')), /requires the command argument/],
    [resourceSource(provisionerBlock('local-exec', 'command = "echo"', 'connection {', '}')), /cannot contain a connection block/],
    [resourceSource(provisionerBlock('local-exec', 'command = "echo"', 'unsupported = true')), /Unsupported local-exec provisioner argument/],
    [resourceSource(provisionerBlock('remote-exec'), connectionBlock('host = "example.test"')), /requires exactly one of inline, script, or scripts/],
    [resourceSource(provisionerBlock('remote-exec', 'inline = ["one"]', 'script = "run.sh"'), connectionBlock('host = "example.test"')), /requires exactly one of inline, script, or scripts/],
    [resourceSource(provisionerBlock('remote-exec', 'inline = ["one"]')), /requires a connection block/],
    [resourceSource(provisionerBlock('file', 'source = "file.txt"'), connectionBlock('host = "example.test"')), /requires exactly one of source or content and a destination/],
    [resourceSource(provisionerBlock('file', 'content = "contents"', 'source = "file.txt"', 'destination = "out"'), connectionBlock('host = "example.test"')), /requires exactly one of source or content and a destination/],
    [resourceSource(provisionerBlock('file', 'source = "file.txt"', 'destination = "out"')), /requires a connection block/],
    [resourceSource(provisionerBlock('file', 'source = "file.txt"', 'destination = "out"', 'extra = true'), connectionBlock('host = "example.test"')), /Unsupported file provisioner argument/],
    [resourceSource(provisionerBlock('remote-exec', 'inline = ["one"]', 'when = "apply"'), connectionBlock('host = "example.test"')), /when must be one of create or destroy/],
    [resourceSource(provisionerBlock('local-exec', 'command = "echo"', 'on_failure = "ignore"')), /on_failure must be one of continue or fail/],
    [resourceSource(provisionerBlock('local-exec', 'command = "echo"'), `${connectionBlock()}\n${connectionBlock()}`), /only one connection block/],
    [resourceSource(provisionerBlock('file', 'source = "file.txt"', 'destination = "out"', 'connection {', '}', 'connection {', '}'), connectionBlock('host = "example.test"')), /can contain only one connection block/],
    [resourceSource(provisionerBlock('remote-exec', 'inline = ["one"]', 'when = true'), connectionBlock('host = "example.test"')), /when must be one of create or destroy/],
    [resourceSource(provisionerBlock('local-exec', 'command = "echo"', 'on_failure = false')), /on_failure must be one of continue or fail/],
  ];

  for (const [source, message] of cases) {
    assert.throws(() => validateResourceProvisionerConfig(parseResource(source)), message);
  }
});

test('rejects file provisioners that supply both source and content at execution time', async (t) => {
  const directory = makeDirectory(t);
  const file = provisionerBlock('file', 'source = "upload.txt"', 'content = "contents"', 'destination = "/remote/file"');
  await assert.rejects(
    runResource(directory, resourceSource(file, connectionBlock('host = "example.test"'))),
    /file provisioner for terraform_data\.example failed: The file provisioner requires exactly one of source or content\./,
  );
});

test('rejects empty file provisioner destinations and sources before transport setup', async (t) => {
  const directory = makeDirectory(t);
  const connection = connectionBlock('host = "example.test"');
  const emptyDestination = provisionerBlock('file', 'content = "contents"', 'destination = ""');
  const emptySource = provisionerBlock('file', 'source = ""', 'destination = "/remote/file"');

  await assert.rejects(
    runResource(directory, resourceSource(emptyDestination, connection)),
    /file provisioner for terraform_data\.example failed: The file provisioner destination must be non-empty\./u,
  );
  await assert.rejects(
    runResource(directory, resourceSource(emptySource, connection)),
    /file provisioner for terraform_data\.example failed: The file provisioner source must be non-empty\./u,
  );
});

test('requires SSH_AUTH_SOCK when SSH agent authentication is enabled', async (t) => {
  const directory = makeDirectory(t);
  const previousSocket = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  t.after(() => {
    if (previousSocket === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previousSocket;
  });

  const remote = provisionerBlock('remote-exec', 'inline = ["echo ready"]');
  const connection = connectionBlock('host = "example.test"', 'agent = true');
  await assert.rejects(
    runResource(directory, resourceSource(remote, connection)),
    /SSH agent authentication was requested, but SSH_AUTH_SOCK is not set\./,
  );
});

test('validates SSH and WinRM connection settings before opening a transport', async (t) => {
  const directory = makeDirectory(t);
  const cases = [
    [connectionBlock(), /connection requires host/],
    [connectionBlock('host = "example.test"', 'type = "telnet"'), /connection type "telnet" is not supported/],
    [connectionBlock('host = "example.test"', 'port = 65536'), /port must be between 1 and 65535/],
    [connectionBlock('host = "example.test"', 'agent = "false"'), /argument "agent" must be a boolean/],
    [connectionBlock('host = "example.test"', 'target_platform = "macos"'), /target_platform must be unix or windows/],
    [connectionBlock('host = "example.test"', 'certificate = "cert"'), /certificates require a private_key/],
    [connectionBlock('host = "example.test"', 'bastion_host = "bastion.test"', 'bastion_port = 0'), /bastion port must be between 1 and 65535/],
    [connectionBlock('host = "example.test"', 'proxy_host = "proxy.test"', 'proxy_port = 0'), /proxy_port must be between 1 and 65535/],
    [connectionBlock('host = "example.test"', 'proxy_host = "proxy.test"', 'proxy_port = 8080', 'proxy_scheme = "ftp"'), /proxy_scheme must be http, https, or socks5/],
    [connectionBlock('host = "example.test"', 'unsupported = true'), /argument "unsupported" is not supported yet/],
    [connectionBlock('host = "example.test"', 'nested {', '}'), /Unsupported nested "nested" block in connection settings/],
    [connectionBlock('host = "example.test"', 'type = "winrm"', 'https = true', 'port = 65536'), /port must be between 1 and 65535/],
    [connectionBlock('host = "example.test"', 'type = "ssh"', 'timeout = 5'), /argument "timeout" must be a string/],
  ];
  const remote = provisionerBlock('remote-exec', 'inline = ["echo ready"]');
  for (const [connection, message] of cases) {
    const source = resourceSource(remote, connection);
    await assert.rejects(runResource(directory, source), message);
  }
});

test('runs WinRM scripts and uploads content, files and directory trees', async (t) => {
  const directory = makeDirectory(t);
  const { commands, actions, port } = await winrmFixture(t);
  mkdirSync(join(directory, 'source/nested'), { recursive: true });
  writeFileSync(join(directory, 'source/nested/item.txt'), 'directory-file');
  writeFileSync(join(directory, 'upload.txt'), 'standalone-file');
  const connection = connectionBlock(
    'type = "winrm"',
    'host = "127.0.0.1"',
    `port = ${port}`,
    'user = "fixture-user"',
    'password = "fixture-password"',
    'timeout = "1s"',
  );

  const remote = provisionerBlock('remote-exec', 'inline = ["Write-Output ready"]');
  await runResource(directory, resourceSource(remote, connection));

  const content = provisionerBlock('file',
    'content = "content-upload"',
    `destination = ${JSON.stringify("C:/folder's/content.txt")}`,
  );
  await runResource(directory, resourceSource(content, connection));

  const file = provisionerBlock('file', 'source = "upload.txt"', 'destination = "C:/destination"');
  await runResource(directory, resourceSource(file, connection));

  const tree = provisionerBlock('file', 'source = "source"', 'destination = "C:/payload"');
  await runResource(directory, resourceSource(tree, connection));

  const powershell = commands.filter(({ command }) => command === 'powershell.exe')
    .map(({ args }) => Buffer.from(args.at(-1), 'base64').toString('utf16le'));
  const uploadedScripts = powershell.flatMap((script) =>
    [...script.matchAll(/AppendAllText\([^,]+, '([^']*)'\)/g)].map((match) => Buffer.from(match[1], 'base64').toString('utf8')));
  assert.ok(uploadedScripts.some((script) => script.includes("C:/folder''s/content.txt")));
  assert.ok(uploadedScripts.some((script) => script.includes('Test-Path -LiteralPath $destination')));
  assert.ok(uploadedScripts.some((script) => script.includes('[IO.Directory]::CreateDirectory($destination)')));
  assert.ok(uploadedScripts.some((script) => script.includes(Buffer.from('standalone-file').toString('base64'))));
  assert.ok(uploadedScripts.some((script) => script.includes(Buffer.from('directory-file').toString('base64'))));
  assert.ok(actions.some((action) => action.endsWith('/Command')));
  assert.ok(actions.some((action) => action.endsWith('/Delete')));
});

test('runs saved destroy provisioners in dependency order', async (t) => {
  const directory = makeDirectory(t);
  const output = join(directory, 'order.txt');
  const makeRemovedProvisioner = (name) => parseResource(resourceSource(localExec(
    `require('node:fs').appendFileSync(${JSON.stringify(output)}, ${JSON.stringify(name + '\n')})`,
    { quiet: true, when: 'destroy' },
  ))).body.items.find((item) => item.kind === 'block' && item.type === 'provisioner');
  const scope = savedScope(objectValue(new Map([['label', stringValue('saved')]])));
  const plan = {
    directory,
    removed_provisioners: [
      { address: 'terraform_data.dependent', provisioners: [makeRemovedProvisioner('dependent')], scope },
      { address: 'terraform_data.base', provisioners: [makeRemovedProvisioner('base')], scope },
    ],
    terraform_data_operations: [
      { action: 'delete', resource_name: 'base', dependencies: [] },
      { action: 'delete', resource_name: 'dependent', dependencies: ['terraform_data.base'] },
    ],
  };

  await runPlainRemovedProvisioners(plan, parsedState());

  assert.equal(readFileSync(output, 'utf8'), 'dependent\nbase\n');
  await runRemovedProvisioners({ directory }, 'terraform_data.missing', savedScope(), objectValue(new Map()));
});

test('skips tainted removed resources and reports dependency cycles', async (t) => {
  const directory = makeDirectory(t);
  const output = join(directory, 'tainted.txt');
  const provisioner = parseResource(resourceSource(localExec(
    `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'ran')`,
    { quiet: true, when: 'destroy' },
  ))).body.items.find((item) => item.kind === 'block' && item.type === 'provisioner');
  const plan = {
    directory,
    removed_provisioners: [{ address: 'terraform_data.tainted', provisioners: [provisioner], scope: savedScope() }],
    terraform_data_operations: [{ action: 'delete', resource_name: 'tainted', dependencies: [] }],
  };
  const state = parsedState([{
    mode: 'managed',
    type: 'terraform_data',
    name: 'tainted',
    provider: 'provider["terraform.io/builtin/terraform"]',
    instances: [{ schema_version: 0, status: 'tainted', attributes: { id: 'id', input: 'saved-input', output: 'saved-output' } }],
  }]);

  assert.equal(terraformDataSelfValue(state, 'terraform_data.tainted').type.kind, 'object');
  await runPlainRemovedProvisioners(plan, state);
  assert.throws(() => readFileSync(output), { code: 'ENOENT' });

  const cycle = {
    ...plan,
    terraform_data_operations: [
      { action: 'delete', resource_name: 'first', dependencies: ['terraform_data.second'] },
      { action: 'delete', resource_name: 'second', dependencies: ['terraform_data.first'] },
    ],
  };
  await assert.rejects(runPlainRemovedProvisioners(cycle, parsedState()), /Resource dependency cycle includes/);
});

test('matches removed provisioners for numeric and string resource instances', async (t) => {
  const directory = makeDirectory(t);
  const scope = savedScope();
  const plan = {
    directory,
    removed_provisioners: [
      { address: 'terraform_data.number[0]', provisioners: [], scope },
      { address: 'module.example.terraform_data.named["blue"]', provisioners: [], scope },
    ],
    terraform_data_operations: [
      { action: 'delete', resource_name: 'number', instance_key: { kind: 'number', value: 0 }, dependencies: [] },
      {
        action: 'delete',
        module_address: 'module.example',
        resource_name: 'named',
        instance_key: { kind: 'string', value: 'blue' },
        dependencies: [],
      },
    ],
  };

  await runPlainRemovedProvisioners(plan, parsedState());
});

test('skips empty and unmatched removed-provisioner plans', async (t) => {
  const directory = makeDirectory(t);
  const state = parsedState();
  await runPlainRemovedProvisioners({ directory }, state);
  await runPlainRemovedProvisioners({ directory, removed_provisioners: [] }, state);
  await runPlainRemovedProvisioners({
    directory,
    removed_provisioners: [{ address: 'terraform_data.saved', provisioners: [], scope: savedScope() }],
  }, state);
  await runPlainRemovedProvisioners({
    directory,
    removed_provisioners: [{ address: 'terraform_data.saved', provisioners: [], scope: savedScope() }],
    terraform_data_operations: [{ action: 'delete', resource_name: 'unmatched', dependencies: [] }],
  }, state);
});

