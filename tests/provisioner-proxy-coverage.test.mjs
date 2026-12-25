import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import ssh2 from 'ssh2';
import { parseHcl } from '../dist/hcl/parser.js';
import { runResourceProvisioners, validateResourceProvisionerConfig } from '../dist/operations/provisioners.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue } from '../dist/runtime/value.js';

const scope = encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack.toString('base64');
const self = objectValue(new Map());

function fixture(t, options = {}) {
  const connections = [];
  const forwards = [];
  const socketData = [];
  const channels = [];
  const commands = [];
  const sftpCalls = { writes: [], unlinks: [], stats: [], mkdirs: [], fastPuts: [] };

  t.mock.method(ssh2.Client.prototype, 'connect', function (configuration) {
    connections.push(configuration);
    if (configuration.sock && options.observeSocketData) {
      const buffered = configuration.sock.read();
      if (buffered) socketData.push(Buffer.from(buffered));
      configuration.sock.on('data', (chunk) => socketData.push(Buffer.from(chunk)));
      configuration.sock.resume();
    }
    if (options.connectBehavior) return options.connectBehavior.call(this, configuration, connections.length);
    queueMicrotask(() => this.emit('ready'));
    return this;
  });
  t.mock.method(ssh2.Client.prototype, 'end', function () { return this; });
  const sftp = {
    writeFile(path, contents, callback) {
      sftpCalls.writes.push({ path, contents: Buffer.from(contents) });
      callback(options.writeFileError ?? null);
    },
    unlink(path, callback) { sftpCalls.unlinks.push(path); callback(options.unlinkError ?? null); },
    stat(path, callback) {
      sftpCalls.stats.push(path);
      const result = options.statBehavior?.(path) ?? { mode: 0o100644 };
      if (result instanceof Error) callback(result);
      else callback(null, result);
    },
    mkdir(path, callback) { sftpCalls.mkdirs.push(path); callback(options.mkdirError ?? null); },
    fastPut(localPath, remotePath, callback) {
      sftpCalls.fastPuts.push({ localPath, remotePath });
      callback(options.fastPutError ?? null);
    },
    end() {},
  };
  t.mock.method(ssh2.Client.prototype, 'sftp', function (callback) {
    callback(options.sftpError ?? null, options.sftpError ? undefined : sftp);
    return this;
  });
  t.mock.method(ssh2.Client.prototype, 'exec', function (command, callback) {
    commands.push(command);
    if (options.execError) {
      callback(options.execError);
      return this;
    }
    const channel = new PassThrough();
    channel.stderr = new PassThrough();
    callback(null, channel);
    queueMicrotask(() => {
      channel.emit('exit', options.exitCode ?? 0, options.signal);
      channel.emit('close');
    });
    return this;
  });
  t.mock.method(ssh2.Client.prototype, 'forwardOut', function (originHost, originPort, targetHost, targetPort, callback) {
    forwards.push({ originHost, originPort, targetHost, targetPort });
    if (options.forwardOutBehavior) return options.forwardOutBehavior.call(this, forwards.at(-1), callback);
    const channel = new PassThrough();
    channels.push(channel);
    callback(null, channel);
    return this;
  });

  const run = async ({
    host = 'example.test',
    connection = [],
    directory = process.cwd(),
    attributes = ['inline = ["echo ready"]'],
    validate = true,
  } = {}) => {
    const source = [
      'resource "terraform_data" "example" {',
      '  connection {',
      `    host = ${JSON.stringify(host)}`,
      ...(connection.some((line) => line.startsWith('agent =')) ? [] : ['    agent = false']),
      ...connection.map((line) => `    ${line}`),
      '  }',
      '  provisioner "remote-exec" {',
      ...attributes.map((line) => `    ${line}`),
      '  }',
      '}',
    ].join('\n');
    const parsed = parseHcl(source);
    assert.deepEqual(parsed.diagnostics, []);
    const resource = parsed.body.items[0];
    if (validate) validateResourceProvisionerConfig(resource);
    await runResourceProvisioners(
      { directory },
      resource,
      scope,
      'terraform_data.example',
      self,
      'create',
    );
  };

  const runFile = async ({ directory = process.cwd(), host = 'example.test', connection = [], attributes = [] } = {}) => {
    const source = [
      'resource "terraform_data" "example" {',
      '  connection {',
      `    host = ${JSON.stringify(host)}`,
      ...(connection.some((line) => line.startsWith('agent =')) ? [] : ['    agent = false']),
      ...connection.map((line) => `    ${line}`),
      '  }',
      '  provisioner "file" {',
      ...attributes.map((line) => `    ${line}`),
      '  }',
      '}',
    ].join('\n');
    const parsed = parseHcl(source);
    assert.deepEqual(parsed.diagnostics, []);
    const resource = parsed.body.items[0];
    validateResourceProvisionerConfig(resource);
    await runResourceProvisioners(
      { directory },
      resource,
      scope,
      'terraform_data.example',
      self,
      'create',
    );
  };

  return { run, runFile, connections, forwards, channels, socketData, commands, sftpCalls };
}

async function tcpServer(t, onConnection) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { port: address.port };
}

function sshString(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

async function sshAgentServer(t, keys) {
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 5) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length + 4) return;
        const requestType = buffer[4];
        buffer = buffer.subarray(length + 4);
        if (requestType !== 11) continue;
        const count = Buffer.alloc(4);
        count.writeUInt32BE(keys.length);
        const payload = Buffer.concat([
          Buffer.from([12]),
          count,
          ...keys.flatMap(({ publicKey, comment }) => [sshString(publicKey), sshString(comment)]),
        ]);
        const responseLength = Buffer.alloc(4);
        responseLength.writeUInt32BE(payload.length);
        socket.write(Buffer.concat([responseLength, payload]));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(tmpdir(), `terraform-ts-agent-${process.pid}-${Math.random().toString(16).slice(2)}.sock`), resolve);
  });
  const address = server.address();
  const socketPath = typeof address === 'string' ? address : address.path;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(socketPath, { force: true });
  });
  return socketPath;
}

async function httpProxy(t, respond = (socket) => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')) {
  const requests = [];
  const server = await tcpServer(t, (socket) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      socket.removeListener('data', onData);
      requests.push(buffer.subarray(0, end + 4).toString('latin1'));
      respond(socket, requests.at(-1));
    };
    socket.on('data', onData);
  });
  return { ...server, requests };
}

function socksReply({ version = 5, status = 0, addressType = 1 } = {}) {
  const address = addressType === 1
    ? [127, 0, 0, 1]
    : addressType === 4
      ? Array(16).fill(0)
      : addressType === 3
        ? [6, ...Buffer.from('proxy!')]
        : [];
  return Buffer.from([version, status, 0, addressType, ...address, 0, 0]);
}

async function socksProxy(t, options = {}) {
  const greetings = [];
  const authentications = [];
  const requests = [];
  const server = await tcpServer(t, (socket) => {
    let buffer = Buffer.alloc(0);
    let phase = 'greeting';
    const consume = (length) => {
      const frame = Buffer.from(buffer.subarray(0, length));
      buffer = buffer.subarray(length);
      return frame;
    };
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (true) {
        if (phase === 'greeting') {
          if (buffer.length < 2) return;
          const length = 2 + buffer[1];
          if (buffer.length < length) return;
          greetings.push(consume(length));
          socket.write(Buffer.from([options.greetingVersion ?? 5, options.method ?? 0]));
          phase = options.method === 2 ? 'authentication' : 'request';
          continue;
        }
        if (phase === 'authentication') {
          if (buffer.length < 2) return;
          const usernameLength = buffer[1];
          if (buffer.length < 2 + usernameLength + 1) return;
          const passwordLength = buffer[2 + usernameLength];
          const length = 2 + usernameLength + 1 + passwordLength;
          if (buffer.length < length) return;
          authentications.push(consume(length));
          socket.write(Buffer.from([options.authenticationVersion ?? 1, options.authenticationStatus ?? 0]));
          phase = 'request';
          continue;
        }
        if (phase === 'request') {
          if (buffer.length < 4) return;
          const addressType = buffer[3];
          let addressLength;
          if (addressType === 1) addressLength = 4;
          else if (addressType === 4) addressLength = 16;
          else if (addressType === 3) {
            if (buffer.length < 5) return;
            addressLength = 1 + buffer[4];
          } else return;
          const length = 4 + addressLength + 2;
          if (buffer.length < length) return;
          requests.push(consume(length));
          const reply = options.response ?? socksReply(options.responseOptions);
          if (options.fragmentResponse) {
            socket.write(reply.subarray(0, 2));
            setTimeout(() => socket.write(reply.subarray(2)), 5);
          } else {
            socket.write(reply);
          }
          phase = 'complete';
          continue;
        }
        return;
      }
    };
    socket.on('data', onData);
  });
  return { ...server, greetings, authentications, requests };
}

function proxySettings(port, { scheme, username, password, timeout } = {}) {
  return [
    `proxy_host = "127.0.0.1"`,
    `proxy_port = ${port}`,
    ...(scheme ? [`proxy_scheme = ${JSON.stringify(scheme)}`] : []),
    ...(username === undefined ? [] : [`proxy_user_name = ${JSON.stringify(username)}`]),
    ...(password === undefined ? [] : [`proxy_user_password = ${JSON.stringify(password)}`]),
    ...(timeout ? [`timeout = ${JSON.stringify(timeout)}`] : []),
  ];
}

test('opens authenticated HTTP CONNECT routes and formats IPv6 targets', async (t) => {
  const proxy = await httpProxy(t);
  const client = fixture(t);
  const targetHost = '2001:db8::1';
  await client.run({
    host: targetHost,
    connection: ['port = 2222', ...proxySettings(proxy.port, { username: 'terraform', password: 'secret' })],
  });

  assert.match(proxy.requests[0], /^CONNECT \[2001:db8::1\]:2222 HTTP\/1\.1\r\n/);
  assert.match(proxy.requests[0], /Host: \[2001:db8::1\]:2222\r\n/);
  assert.match(proxy.requests[0], /Proxy-Authorization: Basic dGVycmFmb3JtOnNlY3JldA==\r\n/);
  assert.ok(client.connections[0].sock);

  const defaultSchemeProxy = await httpProxy(t);
  await client.run({ connection: [
    'proxy_host = "127.0.0.1"',
    `proxy_port = ${defaultSchemeProxy.port}`,
    'proxy_scheme = ""',
  ] });
  assert.equal(defaultSchemeProxy.requests.length, 1);
});

test('uses proxy and bastion routes for file provisioners and closes failed SFTP sessions', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-file-routes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'source.txt'), 'file contents');

  const proxy = await httpProxy(t);
  const throughProxy = fixture(t, { statBehavior: () => ({ mode: 0o100644 }) });
  await throughProxy.runFile({
    directory,
    connection: proxySettings(proxy.port),
    attributes: ['source = "source.txt"', 'destination = "/remote/source.txt"'],
  });
  assert.equal(proxy.requests.length, 2);

  const throughBastion = fixture(t, { statBehavior: () => ({ mode: 0o100644 }) });
  await throughBastion.runFile({
    directory,
    connection: ['bastion_host = "bastion.example.test"', 'bastion_port = 2200'],
    attributes: ['source = "source.txt"', 'destination = "/remote/source.txt"'],
  });
  assert.equal(throughBastion.connections.length, 4);

  const failedSftp = fixture(t, { sftpError: new Error('SFTP unavailable') });
  await assert.rejects(failedSftp.runFile({
    attributes: ['content = "contents"', 'destination = "/remote/content.txt"'],
  }), /SFTP unavailable/u);
});

test('creates remote directory trees with relative destinations', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-relative-upload-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tree'));
  writeFileSync(join(directory, 'tree', 'item.txt'), 'item');
  const client = fixture(t, { statBehavior: () => new Error('missing') });

  await client.runFile({
    directory,
    attributes: ['source = "tree/"', 'destination = "relative/output/"'],
  });

  assert.ok(client.sftpCalls.mkdirs.includes('relative'));
  assert.ok(client.sftpCalls.mkdirs.includes('relative/output'));
});

test('quotes Windows remote script paths and uploads SSH files with SFTP', async (t) => {
  const client = fixture(t, {
    statBehavior(path) {
      if (path === '/remote/existing') return { mode: 0o040755 };
      return Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  });
  await client.run({
    connection: [
      'target_platform = "windows"',
      `script_path = ${JSON.stringify('C:/Temp/quoted "script".cmd')}`,
    ],
  });
  assert.equal(client.commands[0], 'cmd.exe /C "C:/Temp/quoted ""script"".cmd"');

  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-sftp-upload-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'single.txt'), 'single');
  mkdirSync(join(directory, 'tree/nested'), { recursive: true });
  writeFileSync(join(directory, 'tree/nested/item.txt'), 'nested');

  await client.runFile({
    directory,
    attributes: ['source = "single.txt"', 'destination = "/remote/existing"'],
  });
  await client.runFile({
    directory,
    attributes: ['source = "single.txt"', 'destination = "/remote/new-file"'],
  });
  await client.runFile({
    directory,
    attributes: ['content = "uploaded content"', 'destination = "/remote/content.txt"'],
  });
  await client.runFile({
    directory,
    attributes: ['source = "tree/"', 'destination = "/remote/tree/"'],
  });
  await client.runFile({
    directory,
    connection: ['target_platform = "windows"'],
    attributes: ['source = "tree/"', 'destination = "C:/remote/tree/"'],
  });

  assert.deepEqual(client.sftpCalls.fastPuts.map(({ remotePath }) => remotePath), [
    '/remote/existing/single.txt',
    '/remote/new-file',
    '/remote/tree/nested/item.txt',
    'C:/remote/tree/nested/item.txt',
  ]);
  assert.deepEqual(client.sftpCalls.writes.filter(({ path }) => path === '/remote/content.txt')
    .map(({ path, contents }) => [path, contents.toString()]), [
    ['/remote/content.txt', 'uploaded content'],
  ]);
  assert.ok(client.sftpCalls.mkdirs.includes('/remote/tree'));
  assert.ok(client.sftpCalls.mkdirs.includes('/remote/tree/nested'));
  assert.ok(client.sftpCalls.mkdirs.includes('C:/remote/tree'));
});

test('reports SSH file upload failures and rejects a remote file where a directory is required', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-sftp-failure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'tree'));
  writeFileSync(join(directory, 'tree/item.txt'), 'item');

  const filePath = fixture(t, { statBehavior: () => ({ mode: 0o100644 }) });
  await assert.rejects(
    filePath.runFile({ directory, attributes: ['source = "tree/"', 'destination = "/remote/file/"'] }),
    /is not a directory/,
  );
  assert.deepEqual(filePath.sftpCalls.mkdirs, []);

  const writeFailure = fixture(t, { writeFileError: new Error('remote write failed') });
  await assert.rejects(
    writeFailure.runFile({ directory, attributes: ['content = "contents"', 'destination = "/remote/content.txt"'] }),
    /remote write failed/,
  );

  const putFailure = fixture(t, {
    fastPutError: new Error('remote file transfer failed'),
    statBehavior: () => new Error('missing'),
  });
  await assert.rejects(
    putFailure.runFile({ directory, attributes: ['source = "tree/item.txt"', 'destination = "/remote/item.txt/"'] }),
    /remote file transfer failed/,
  );

  const mkdirFailure = fixture(t, {
    mkdirError: new Error('remote directory creation failed'),
    statBehavior: () => new Error('missing'),
  });
  await assert.rejects(
    mkdirFailure.runFile({ directory, attributes: ['source = "tree/"', 'destination = "/remote/tree/"'] }),
    /remote directory creation failed/,
  );

  const stringError = fixture(t, { writeFileError: 'remote write returned a string error' });
  await assert.rejects(
    stringError.runFile({ directory, attributes: ['content = "contents"', 'destination = "/remote/content.txt"'] }),
    /remote write returned a string error/,
  );
});

test('rejects local directory sockets and symlink cycles before connecting', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-local-file-types-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'cycle'));
  symlinkSync(join(directory, 'cycle'), join(directory, 'cycle/loop'), 'dir');

  const cycle = fixture(t);
  await assert.rejects(
    cycle.runFile({ directory, attributes: ['source = "cycle"', 'destination = "/remote/cycle"'] }),
    /contains a symlink cycle/,
  );

  const socketDirectory = join(directory, 'socket-tree');
  mkdirSync(socketDirectory);
  const socketPath = join(socketDirectory, 'socket-entry');
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

  const socket = fixture(t);
  await assert.rejects(
    socket.runFile({ directory, attributes: ['source = "socket-tree"', 'destination = "/remote/socket-tree"'] }),
    /cannot upload/,
  );
  assert.equal(socket.connections.length, 0);
});

test('reports SSH remote command setup and exit failures', async (t) => {
  const setupFailure = fixture(t, { execError: new Error('remote command setup failed') });
  await assert.rejects(setupFailure.run(), /remote command setup failed/);

  const exitFailure = fixture(t, { exitCode: 9 });
  await assert.rejects(exitFailure.run(), /remote command exited with status 9/);

  const signalFailure = fixture(t, { exitCode: null, signal: 'SIGTERM' });
  await assert.rejects(signalFailure.run(), /remote command ended after SIGTERM/);

  const cleanupFailure = fixture(t, { unlinkError: new Error('remote cleanup failed') });
  await cleanupFailure.run();
  assert.equal(cleanupFailure.sftpCalls.unlinks.length, 1);

  const closeAfterReady = fixture(t, {
    connectBehavior() {
      queueMicrotask(() => {
        this.emit('ready');
        this.emit('close');
      });
      return this;
    },
  });
  await closeAfterReady.run();
});

test('reports HTTPS proxy handshakes and proxy socket errors', async (t) => {
  const client = fixture(t);
  const plainProxy = await tcpServer(t, (socket) => socket.end('This proxy is not using TLS.'));
  await assert.rejects(
    client.run({ connection: proxySettings(plainProxy.port, { scheme: 'https', timeout: '30ms' }) }),
    /TLS|socket|handshake|ECONNRESET|wrong version/i,
  );

  const brokenProxy = await tcpServer(t, (socket) => {
    socket.on('error', () => {});
    socket.destroy(new Error('fixture proxy failure'));
  });
  await assert.rejects(
    client.run({ connection: proxySettings(brokenProxy.port, { timeout: '30ms' }) }),
    /socket|proxy|ECONNRESET|hang up/i,
  );
});

test('reads remote script files and rejects invalid remote command shapes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-remote-script-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'first.sh'), 'echo first');
  writeFileSync(join(directory, 'second.sh'), 'echo second');
  const client = fixture(t);

  await client.run({ directory, attributes: ['script = "first.sh"'] });
  await client.run({ directory, attributes: ['scripts = ["first.sh", "second.sh"]'] });
  const uploaded = client.sftpCalls.writes.map(({ contents }) => contents.toString());
  assert.ok(uploaded.includes('#!/bin/sh\necho first'));
  assert.ok(uploaded.includes('#!/bin/sh\necho second'));

  const invalidCases = [
    { attributes: ['inline = [""]'], expected: /inline commands must be non-empty strings/ },
    { attributes: ['script = ""'], expected: /script path must be a non-empty string/ },
    { attributes: ['scripts = [""]'], expected: /script paths must be non-empty strings/ },
    { attributes: [], validate: false, expected: /Remote-exec requires inline, script, or scripts/ },
    { attributes: ['inline = "echo"'], expected: /must be a list of strings/ },
    { attributes: ['inline = [1]'], expected: /must contain only known strings/ },
    { attributes: ['script = 1'], expected: /must be a string/ },
  ];
  for (const item of invalidCases) {
    await assert.rejects(
      client.run({ attributes: item.attributes, validate: item.validate ?? true }),
      item.expected,
    );
  }
});

test('verifies SSH host keys supplied as public keys and SHA256 fingerprints', async (t) => {
  const firstKey = ssh2.utils.generateKeyPairSync('ed25519').public;
  const secondKey = ssh2.utils.generateKeyPairSync('ed25519').public;
  const firstParsed = ssh2.utils.parseKey(firstKey);
  const secondParsed = ssh2.utils.parseKey(secondKey);
  assert.ok(!Array.isArray(firstParsed) && !(firstParsed instanceof Error));
  assert.ok(!Array.isArray(secondParsed) && !(secondParsed instanceof Error));
  const publicKeyBytes = firstParsed.getPublicSSH();
  const client = fixture(t);

  await client.run({ connection: [`host_key = ${JSON.stringify(firstKey)}`] });
  const publicKeyVerifier = client.connections.at(-1).hostVerifier;
  assert.equal(publicKeyVerifier(publicKeyBytes), true);
  assert.equal(publicKeyVerifier(secondParsed.getPublicSSH()), false);

  const fingerprint = createHash('sha256').update(publicKeyBytes).digest('base64').replace(/=+$/, '');
  await client.run({ connection: [`host_key = ${JSON.stringify(`SHA256:${fingerprint}`)}`] });
  const fingerprintConnection = client.connections.at(-1);
  assert.equal(fingerprintConnection.hostHash, 'sha256');
  assert.equal(fingerprintConnection.hostVerifier(createHash('sha256').update(publicKeyBytes).digest('hex')), true);
  assert.equal(fingerprintConnection.hostVerifier(createHash('sha256').update(secondParsed.getPublicSSH()).digest('hex')), false);

  await assert.rejects(client.run({ connection: ['host_key = "not a host key"'] }), /must be a public key or SHA256 fingerprint/);

  await client.run({ host: '[2001:db8::1]', connection: [`host_key = ${JSON.stringify(firstKey)}`] });
  assert.equal(client.connections.at(-1).hostVerifier(publicKeyBytes), true);
  assert.equal(client.connections.at(-1).hostVerifier(secondParsed.getPublicSSH()), false);
});

test('configures SSH authentication from private-key, password, and certificate settings', async (t) => {
  const client = fixture(t);
  await client.run({ connection: [
    'private_key = "fixture-private-key"',
    'password = "fixture-password"',
    'certificate = "fixture-certificate"',
  ] });
  const configured = client.connections.at(-1);
  assert.deepEqual(configured.authHandler, ['none', 'publickey', 'password', 'keyboard-interactive']);
  assert.equal(configured.privateKey, 'fixture-private-key');
  assert.equal(configured.password, 'fixture-password');
  assert.equal(configured.certificate, 'fixture-certificate');
  assert.equal(configured.tryKeyboard, true);

  await client.run();
  const unauthenticated = client.connections.at(-1);
  assert.deepEqual(unauthenticated.authHandler, ['none']);
  assert.equal(unauthenticated.privateKey, undefined);
  assert.equal(unauthenticated.password, undefined);
  assert.equal(unauthenticated.certificate, undefined);
});

test('orders SSH agent identities using the configured private key', { skip: process.platform === 'win32' }, async (t) => {
  const target = ssh2.utils.generateKeyPairSync('ed25519');
  const other = ssh2.utils.generateKeyPairSync('ed25519');
  const socketPath = await sshAgentServer(t, [
    { publicKey: ssh2.utils.parseKey(other.public).getPublicSSH(), comment: 'other@host' },
    { publicKey: ssh2.utils.parseKey(target.public).getPublicSSH(), comment: 'target@host' },
  ]);
  const directory = mkdtempSync(join(tmpdir(), 'terraform-ts-agent-identity-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const identityPath = join(directory, 'id_ed25519');
  writeFileSync(identityPath, target.private);
  const publicIdentityPath = `${identityPath}.pub`;
  writeFileSync(publicIdentityPath, target.public);
  const invalidIdentityPath = join(directory, 'invalid_identity');
  writeFileSync(invalidIdentityPath, 'not a private key');
  const previousSocket = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = socketPath;
  t.after(() => {
    if (previousSocket === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previousSocket;
  });

  let identityError;
  let comments = [];
  const signArgumentCounts = [];
  const forwardedStreams = [];
  const forwardingErrors = [];
  const client = fixture(t, {
    connectBehavior(configuration) {
      const agent = configuration.agent;
      const delegate = agent.delegate;
      const originalSign = delegate.sign;
      const originalGetStream = delegate.getStream;
      delegate.sign = (...arguments_) => {
        signArgumentCounts.push(arguments_.length);
        arguments_.at(-1)(null, Buffer.from('signature'));
      };
      agent.sign(Buffer.from('key'), Buffer.from('data'), () => {});
      agent.sign(Buffer.from('key'), Buffer.from('data'), { hashAlgorithm: 'sha256' }, () => {});
      delegate.sign = originalSign;
      delegate.getStream = (callback) => {
        const stream = new PassThrough();
        forwardedStreams.push(stream);
        callback(null, stream);
      };
      agent.getStream((_error, stream) => forwardedStreams.push(stream));
      delegate.getStream = undefined;
      agent.getStream((error) => forwardingErrors.push(error?.message));
      delegate.getStream = originalGetStream;
      agent.getIdentities((error, keys) => {
        identityError = error;
        comments = keys?.map((key) => key.comment ?? key.pubKey?.comment ?? '') ?? [];
        queueMicrotask(() => this.emit('ready'));
      });
      return this;
    },
  });
  await client.run({ connection: [`agent = true`, `agent_identity = ${JSON.stringify(identityPath)}`] });

  assert.equal(identityError, null);
  assert.deepEqual(comments, ['target@host', 'other@host']);
  assert.deepEqual(signArgumentCounts, [3, 4]);
  assert.equal(forwardedStreams[0], forwardedStreams[1]);
  assert.deepEqual(forwardingErrors, ['The configured SSH agent does not support forwarding.']);

  await client.run({ connection: [`agent = true`, `agent_identity = ${JSON.stringify(publicIdentityPath)}`] });
  assert.deepEqual(comments, ['target@host', 'other@host']);
  await client.run({ connection: [`agent = true`, `agent_identity = ${JSON.stringify(invalidIdentityPath)}`] });
  assert.deepEqual(comments, ['other@host', 'target@host']);
});

test('handles SSH agent errors, missing identity lists, and supported key entry shapes', { skip: process.platform === 'win32' }, async (t) => {
  const previousSocket = process.env.SSH_AUTH_SOCK;
  process.env.SSH_AUTH_SOCK = 'fixture-agent-socket';
  t.after(() => {
    if (previousSocket === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = previousSocket;
  });

  let response = { error: new Error('agent request failed') };
  const results = [];
  const client = fixture(t, {
    connectBehavior(configuration) {
      const agent = configuration.agent;
      agent.delegate.getIdentities = (callback) => callback(response.error ?? null, response.keys);
      agent.getIdentities((error, keys) => {
        results.push({ error: error?.message, keys });
        queueMicrotask(() => this.emit('ready'));
      });
      return this;
    },
  });
  const connection = ['agent = true', 'agent_identity = "missing-identity"'];

  await client.run({ connection });
  assert.equal(results.at(-1).error, 'agent request failed');

  response = {};
  await client.run({ connection });
  assert.equal(results.at(-1).error, 'The SSH agent returned no identity list.');

  const target = ssh2.utils.generateKeyPairSync('ed25519');
  const parsed = ssh2.utils.parseKey(target.public);
  assert.ok(!Array.isArray(parsed) && !(parsed instanceof Error));
  const publicKey = parsed.getPublicSSH();
  response = {
    keys: [
      publicKey,
      Buffer.from(publicKey),
      { pubKey: { pubKey: publicKey, comment: 'nested@host' } },
      { pubKey: publicKey },
      { pubKey: 'malformed public key' },
    ],
  };
  await client.run({ connection });
  assert.equal(results.at(-1).error, undefined);
  assert.equal(results.at(-1).keys.length, response.keys.length);

  response = {
    keys: [
      { pubKey: { pubKey: publicKey, comment: 'agent-target' } },
      { pubKey: { pubKey: publicKey, comment: 'other-agent' } },
    ],
  };
  const previousResults = results.length;
  await client.run({ connection: ['agent = true', 'agent_identity = "target"'] });
  while (results.length === previousResults) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(results.at(-1).keys[0].pubKey.comment, 'agent-target');
});

test('omits HTTP proxy authentication and preserves bytes received with the CONNECT response', async (t) => {
  const proxy = await httpProxy(t, (socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\nssh-prefetched');
  });
  const client = fixture(t, { observeSocketData: true });
  await client.run({ connection: proxySettings(proxy.port) });

  assert.doesNotMatch(proxy.requests[0], /Proxy-Authorization:/);
  assert.ok(client.socketData.some((chunk) => chunk.toString().includes('ssh-prefetched')));
});

test('reports HTTP CONNECT rejection, malformed status, oversized headers, and early closure', async (t) => {
  const client = fixture(t);
  const cases = [
    ['proxy rejection', (socket) => socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'), /HTTP 407/],
    ['malformed status', (socket) => socket.end('not an HTTP response\r\n\r\n'), /HTTP unknown/],
    ['oversized header', (socket) => socket.write(Buffer.alloc(32_769, 0x61)), /exceeded the maximum header size/],
    ['oversized completed header', (socket) => socket.write(Buffer.concat([Buffer.alloc(32_769, 0x61), Buffer.from('\r\n\r\n')])), /exceeded the maximum header size/],
    ['early close', (socket) => socket.end('HTTP/1.1 200 Connection Established\r\n'), /closed the connection during its handshake/],
  ];
  for (const [name, respond, expected] of cases) {
    const proxy = await httpProxy(t, respond);
    await assert.rejects(
      client.run({ connection: proxySettings(proxy.port, { timeout: '30ms' }) }),
      expected,
      name,
    );
  }
});

test('negotiates SOCKS5 IPv4, domain, IPv6, and IPv4-mapped IPv6 targets', async (t) => {
  const client = fixture(t);
  const cases = [
    { host: '192.0.2.44', encodedAddress: [1, 192, 0, 2, 44], addressType: 1, responseType: 1 },
    {
      host: 'db.example.test',
      encodedAddress: [3, Buffer.byteLength('db.example.test'), ...Buffer.from('db.example.test')],
      addressType: 3,
      responseType: 3,
      username: 'alice',
      password: 'secret',
    },
    { host: '2001:db8::1', encodedAddress: [4, 32, 1, 13, 184, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], addressType: 4, responseType: 4 },
    { host: '2001:db8:0:0:0:0:0:1', encodedAddress: [4, 32, 1, 13, 184, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], addressType: 4, responseType: 4, fragmentResponse: true },
    { host: '::ffff:192.0.2.1', encodedAddress: [4, ...Array(10).fill(0), 255, 255, 192, 0, 2, 1], addressType: 4, responseType: 1 },
    { host: '[2001:db8::1]', encodedAddress: [4, 32, 1, 13, 184, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], addressType: 4, responseType: 1 },
  ];

  for (const item of cases) {
    const proxy = await socksProxy(t, {
      method: item.username || item.password ? 2 : 0,
      responseOptions: { addressType: item.responseType },
      fragmentResponse: item.fragmentResponse,
    });
    await client.run({
      host: item.host,
      connection: [
        'port = 2222',
        ...proxySettings(proxy.port, {
          scheme: 'socks5',
          ...(item.username === undefined ? {} : { username: item.username }),
          ...(item.password === undefined ? {} : { password: item.password }),
        }),
      ],
    });

    assert.equal(proxy.greetings.length, 1);
    assert.equal(proxy.requests.length, 1);
    assert.deepEqual([...proxy.requests[0]], [5, 1, 0, ...item.encodedAddress, 8, 174]);
    assert.ok(client.connections.at(-1).sock);
    if (item.username) {
      assert.deepEqual([...proxy.greetings[0]], [5, 2, 0, 2]);
      const authentication = proxy.authentications[0];
      assert.equal(authentication.subarray(2, 2 + authentication[1]).toString(), item.username);
      const passwordOffset = 2 + authentication[1];
      assert.equal(authentication.subarray(passwordOffset + 1, passwordOffset + 1 + authentication[passwordOffset]).toString(), item.password);
    } else {
      assert.deepEqual([...proxy.greetings[0]], [5, 1, 0]);
    }
  }

});

test('reports invalid SOCKS5 greetings, authentication, statuses, and reply addresses', async (t) => {
  const client = fixture(t);
  const cases = [
    {
      name: 'invalid greeting version',
      options: { greetingVersion: 4 },
      host: 'example.test',
      settings: {},
      expected: /invalid greeting/,
    },
    {
      name: 'unsupported selected method',
      options: { method: 1 },
      host: 'example.test',
      settings: {},
      expected: /unsupported authentication method 1/,
    },
    {
      name: 'proxy selected a method the client did not offer',
      options: { method: 2 },
      host: 'example.test',
      settings: {},
      expected: /unsupported authentication method 2/,
    },
    {
      name: 'rejected credentials',
      options: { method: 2, authenticationStatus: 1 },
      host: 'example.test',
      settings: { username: 'alice', password: 'bad' },
      expected: /authentication failed/,
    },
    {
      name: 'invalid authentication version',
      options: { method: 2, authenticationVersion: 2 },
      host: 'example.test',
      settings: { username: 'alice', password: 'secret' },
      expected: /authentication failed/,
    },
    {
      name: 'rejected connection status',
      options: { responseOptions: { status: 5 } },
      host: 'example.test',
      settings: {},
      expected: /connection failed with status 5/,
    },
    {
      name: 'invalid connection version',
      options: { responseOptions: { version: 4 } },
      host: 'example.test',
      settings: {},
      expected: /invalid connection response/,
    },
    {
      name: 'unsupported reply address type',
      options: { response: Buffer.from([5, 0, 0, 5]) },
      host: 'example.test',
      settings: {},
      expected: /unsupported address type 5/,
    },
    {
      name: 'oversized credentials',
      options: { method: 2 },
      host: 'example.test',
      settings: { username: 'u'.repeat(256), password: 'secret' },
      expected: /credentials must each fit within 255 bytes/,
    },
    {
      name: 'IPv6 zone identifier',
      options: {},
      host: 'fe80::1%eth0',
      settings: {},
      expected: /do not support IPv6 zone identifiers/,
    },
    {
      name: 'oversized domain name',
      options: {},
      host: 'h'.repeat(256),
      settings: {},
      expected: /host names must fit within 255 bytes/,
    },
  ];

  for (const item of cases) {
    const proxy = await socksProxy(t, item.options);
    const settings = proxySettings(proxy.port, { scheme: 'socks5', timeout: '30ms', ...item.settings });
    await assert.rejects(client.run({ host: item.host, connection: settings }), item.expected, item.name);
  }

});

test('opens a bastion tunnel directly and through an HTTP proxy', async (t) => {
  const client = fixture(t);
  await client.run({
    host: 'target.example.test',
    connection: ['bastion_host = "bastion.example.test"', 'bastion_port = 2200'],
  });
  assert.equal(client.connections[0].host, 'bastion.example.test');
  assert.equal(client.connections[1].host, 'target.example.test');
  assert.equal(client.connections[1].sock, client.channels[0]);
  assert.deepEqual(client.forwards[0], {
    originHost: '127.0.0.1',
    originPort: 0,
    targetHost: 'target.example.test',
    targetPort: 22,
  });
  assert.equal(client.channels[0].writableEnded, true);

  const proxy = await httpProxy(t);
  await client.run({
    host: 'target-two.example.test',
    connection: [
      'bastion_host = "bastion-two.example.test"',
      'bastion_port = 2201',
      ...proxySettings(proxy.port),
    ],
  });
  assert.match(proxy.requests[0], /^CONNECT bastion-two\.example\.test:2201 HTTP\/1\.1\r\n/);
  assert.ok(client.connections[2].sock);
  assert.equal(client.connections[3].sock, client.channels[1]);
});

test('closes bastion and proxy sockets when a forwarding request fails', async (t) => {
  const closed = [];
  const client = fixture(t, {
    forwardOutBehavior(_request, callback) {
      callback(new Error('forward denied'));
    },
  });
  const proxy = await httpProxy(t, (socket) => {
    socket.on('close', () => closed.push(true));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });

  await assert.rejects(
    client.run({
      host: 'target.example.test',
      connection: [
        'bastion_host = "bastion.example.test"',
        ...proxySettings(proxy.port, { timeout: '20ms' }),
      ],
    }),
    /forward denied/,
  );
  assert.ok(client.connections.length > 0);
  assert.equal(proxy.requests.length, client.connections.length);
  const deadline = Date.now() + 1_000;
  while (closed.length < proxy.requests.length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(closed.length, proxy.requests.length);
});

test('retries a failed SSH connection and opens a fresh proxy route', async (t) => {
  const proxy = await httpProxy(t);
  const client = fixture(t, {
    connectBehavior(configuration, attempt) {
      queueMicrotask(() => {
        if (attempt < 3) this.emit('error', new Error('temporary SSH failure'));
        else this.emit('ready');
      });
      return this;
    },
  });

  await client.run({
    connection: [...proxySettings(proxy.port, { timeout: '5s' })],
  });

  assert.equal(client.connections.length, 3);
  assert.equal(proxy.requests.length, 3);
});

test('reports SSH errors and early closure before authentication completes', async (t) => {
  const state = { event: 'error', message: 'connection refused' };
  const client = fixture(t, {
    connectBehavior() {
      queueMicrotask(() => state.event === 'error' ? this.emit('error', new Error(state.message)) : this.emit('close'));
      return this;
    },
  });
  await assert.rejects(
    client.run({ connection: ['timeout = "30ms"'] }),
    /Unable to connect to example\.test over SSH: connection refused/,
  );
  state.event = 'close';
  await assert.rejects(client.run({ connection: ['timeout = "30ms"'] }), /closed before authentication completed/);
});
