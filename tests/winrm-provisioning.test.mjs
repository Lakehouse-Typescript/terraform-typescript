import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rootCertificates } from 'node:tls';
import test from 'node:test';
import { runWinRmScripts } from '../dist/operations/winrm.js';

function ntlmChallenge({ flags = 0, targetInfo = Buffer.alloc(0) } = {}) {
  const message = Buffer.alloc(48 + targetInfo.length);
  Buffer.from('NTLMSSP\0', 'ascii').copy(message);
  message.writeUInt32LE(2, 8);
  message.writeUInt32LE(flags >>> 0, 20);
  Buffer.from('server!!', 'ascii').copy(message, 24);
  if (targetInfo.length > 0) {
    message.writeUInt16LE(targetInfo.length, 40);
    message.writeUInt16LE(targetInfo.length, 42);
    message.writeUInt32LE(48, 44);
    targetInfo.copy(message, 48);
  }
  return message;
}

async function serverFixture(t, failCommand = false, {
  ntlm = false,
  challenge = ntlmChallenge(),
  authScheme = 'NTLM',
  advertisedSchemes = 'Negotiate, NTLM',
  challengeHeader,
  challengeStatus = 401,
  anonymousStatus = 401,
  actionResponses = {},
  failCreateCount = 0,
} = {}) {
  const commands = [];
  const actions = [];
  const authenticationMessages = [];
  const requestBodies = [];
  const actionResponseCounts = new Map();
  let failedCreates = 0;
  const responseOverride = (actionName) => {
    const index = actionResponseCounts.get(actionName) ?? 0;
    actionResponseCounts.set(actionName, index + 1);
    const configured = actionResponses[actionName];
    return Array.isArray(configured) ? configured[index] : configured;
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requestBodies.push(body);
    const action = /<a:Action[^>]*>([^<]+)<\/a:Action>/.exec(body)?.[1] ?? '';
    const actionName = action.split('/').at(-1) ?? '';
    const respond = (statusCode = 200, result = '') => {
      response.writeHead(statusCode, { 'Content-Type': 'application/soap+xml' });
      response.end(`<response>${result}</response>`);
    };
    if (ntlm) {
      const authorization = request.headers.authorization ?? '';
      const [scheme, encoded] = authorization.split(' ');
      if (!encoded) {
        if (anonymousStatus !== 401) {
          const override = responseOverride(actionName);
          respond(override?.statusCode ?? anonymousStatus, override?.body ?? responseBody(action, failCommand, commands));
        } else {
          response.writeHead(401, { 'WWW-Authenticate': advertisedSchemes });
          response.end();
        }
        return;
      }
      const message = Buffer.from(encoded, 'base64');
      const messageType = message.length >= 12 ? message.readUInt32LE(8) : 0;
      authenticationMessages.push({ scheme, messageType, message });
      if (scheme === authScheme && messageType === 1) {
        if (challengeStatus === 401) {
          const header = challengeHeader ?? `${authScheme} ${challenge.toString('base64')}`;
          response.writeHead(401, { ...(header ? { 'WWW-Authenticate': header } : {}) });
          response.end();
        } else {
          const override = responseOverride(actionName);
          respond(override?.statusCode ?? challengeStatus, override?.body ?? responseBody(action, failCommand, commands));
        }
        return;
      }
      if (scheme !== authScheme || messageType !== 3) {
        response.writeHead(401, { 'WWW-Authenticate': 'NTLM' });
        response.end();
        return;
      }
    }
    actions.push(action);
    if (action.endsWith('/Command')) {
      const command = /<rsp:Command>([^<]+)<\/rsp:Command>/.exec(body)?.[1];
      const args = [...body.matchAll(/<rsp:Arguments>([^<]*)<\/rsp:Arguments>/g)].map((match) => match[1]);
      commands.push({ command, args });
    }
    if (action.endsWith('/Create') && failedCreates < failCreateCount) {
      failedCreates += 1;
      respond(500);
      return;
    }
    const override = responseOverride(actionName);
    respond(override?.statusCode ?? 200, override?.body ?? responseBody(action, failCommand, commands));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  return {
    commands, actions, authenticationMessages, requestBodies,
    connection: {
      host: '127.0.0.1', port: server.address().port, username: 'fixture', password: 'fixture',
      timeoutMilliseconds: 30_000, scriptPath: 'C:/Temp/terraform_%RAND%.cmd',
      https: false, insecure: false, caCert: '', useNtlm: false,
    },
  };
}

function responseBody(action, failCommand, commands) {
  if (action.endsWith('/Create')) return '<rsp:ShellId>shell-1</rsp:ShellId>';
  if (action.endsWith('/Command')) return '<rsp:CommandId>command-1</rsp:CommandId>';
  if (action.endsWith('/Receive')) {
    const code = failCommand && commands.at(-1)?.command === 'cmd.exe' ? 7 : 0;
    return `<rsp:CommandState State="http://example.test/Done"><rsp:ExitCode>${code}</rsp:ExitCode></rsp:CommandState>`;
  }
  return '';
}

test('uploads a script, runs it and removes the temporary files', async (t) => {
  const { commands, actions, connection } = await serverFixture(t);
  await runWinRmScripts(connection, ['echo ready']);
  assert.deepEqual(commands.map(({ command }) => command), [
    'powershell.exe', 'powershell.exe', 'powershell.exe', 'cmd.exe', 'powershell.exe',
  ]);
  const scripts = commands.filter(({ command }) => command === 'powershell.exe')
    .map(({ args }) => Buffer.from(args.at(-1), 'base64').toString('utf16le'));
  assert.match(scripts[0], /WriteAllText/);
  assert.match(scripts[1], /AppendAllText/);
  assert.match(scripts[2], /WriteAllBytes/);
  assert.match(scripts[3], /Remove-Item/);
  assert.equal(actions.filter((action) => action.endsWith('/Create')).length, 6);
  assert.equal(actions.filter((action) => action.endsWith('/Delete')).length, 6);
});

test('cleans up after a failed command and validates the script path', async (t) => {
  const { commands, connection } = await serverFixture(t, true);
  await assert.rejects(runWinRmScripts(connection, ['echo ready']), /exited with status 7/);
  assert.equal(commands.at(-1).command, 'powershell.exe');
  const cleanup = Buffer.from(commands.at(-1).args.at(-1), 'base64').toString('utf16le');
  assert.match(cleanup, /Remove-Item/);
  await assert.rejects(runWinRmScripts({ ...connection, scriptPath: 'C:/Windows/Temp/test.cmd' }, ['echo ready']), /not supported/);
});

test('authenticates with NTLM and includes a MIC when the challenge requests one', async (t) => {
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigUInt64LE(133_000_000_000_000_000n);
  const targetInfo = Buffer.concat([
    Buffer.from([7, 0, 8, 0]), timestamp,
    Buffer.from([6, 0, 4, 0, 2, 0, 0, 0]),
    Buffer.from([0, 0, 0, 0]),
  ]);
  const { authenticationMessages, connection } = await serverFixture(t, false, {
    ntlm: true,
    challenge: ntlmChallenge({ targetInfo }),
  });

  await runWinRmScripts({ ...connection, username: 'DOMAIN\\fixture', useNtlm: true }, ['echo ready']);

  const messageTypes = authenticationMessages.map(({ messageType }) => messageType).filter((type) => type !== 0);
  assert.ok(messageTypes.length >= 2);
  assert.ok(messageTypes.every((type, index) => type === (index % 2 === 0 ? 1 : 3)));
  const authenticate = authenticationMessages.find(({ messageType }) => messageType === 3).message;
  assert.ok(authenticate.length > 80);
  assert.equal(authenticate.readUInt32LE(8), 3);
});

test('generates an NTLM timestamp when target info has no valid timestamp', async (t) => {
  const targetInfo = Buffer.from([7, 0, 4, 0, 1, 2, 3, 4, 0, 0, 0, 0]);
  const { authenticationMessages, connection } = await serverFixture(t, false, {
    ntlm: true,
    challenge: ntlmChallenge({ targetInfo }),
  });

  await runWinRmScripts({ ...connection, useNtlm: true }, []);

  const authenticate = authenticationMessages.find(({ messageType }) => messageType === 3)?.message;
  assert.ok(authenticate);
  assert.equal(authenticate.readUInt32LE(8), 3);
});

test('rejects unsupported and malformed NTLM server challenges', async (t) => {
  const wrongMessageType = ntlmChallenge();
  wrongMessageType.writeUInt32LE(1, 8);
  const cases = [
    [Buffer.alloc(47), /invalid NTLM challenge/],
    [wrongMessageType, /invalid NTLM challenge/],
    [ntlmChallenge({ flags: 0x80 }), /NTLMv1 authentication/],
    [ntlmChallenge({ flags: 0x40000000 }), /key exchange/],
    [(() => {
      const invalid = ntlmChallenge();
      invalid.writeUInt16LE(8, 40);
      invalid.writeUInt32LE(48, 44);
      return invalid;
    })(), /invalid NTLM target information block/],
  ];

  for (const [challenge, message] of cases) {
    const { connection } = await serverFixture(t, false, { ntlm: true, challenge });
    await assert.rejects(
      runWinRmScripts({ ...connection, useNtlm: true, timeoutMilliseconds: 250 }, ['echo ready']),
      message,
    );
  }

  const badSignature = ntlmChallenge();
  badSignature[0] = 0;
  const invalidSignatureServer = await serverFixture(t, false, { ntlm: true, challenge: badSignature });
  await assert.rejects(
    runWinRmScripts({ ...invalidSignatureServer.connection, useNtlm: true, timeoutMilliseconds: 250 }, []),
    /invalid NTLM challenge/,
  );

  const malformedPairs = ntlmChallenge({ targetInfo: Buffer.from([1, 0, 20, 0, 9, 0]) });
  const malformedPairServer = await serverFixture(t, false, { ntlm: true, challenge: malformedPairs });
  await assert.rejects(
    runWinRmScripts({ ...malformedPairServer.connection, useNtlm: true, timeoutMilliseconds: 250 }, []),
    /malformed NTLM target information/,
  );
});

test('handles NTLM advertisement fallbacks and successful anonymous or Negotiate responses', async (t) => {
  const unavailable = await serverFixture(t, false, { ntlm: true, advertisedSchemes: 'Basic realm="fixture"' });
  await assert.rejects(
    runWinRmScripts({ ...unavailable.connection, useNtlm: true, timeoutMilliseconds: 100 }, []),
    /timed out after 100ms/,
  );

  const noChallengeToken = await serverFixture(t, false, { ntlm: true, challengeHeader: 'NTLM' });
  await assert.rejects(
    runWinRmScripts({ ...noChallengeToken.connection, useNtlm: true, timeoutMilliseconds: 100 }, []),
    /timed out after 100ms/,
  );

  const anonymous = await serverFixture(t, false, { ntlm: true, anonymousStatus: 200 });
  await runWinRmScripts({ ...anonymous.connection, useNtlm: true }, []);
  assert.equal(anonymous.authenticationMessages.length, 0);

  const negotiate = await serverFixture(t, false, {
    ntlm: true, authScheme: 'Negotiate', advertisedSchemes: 'Negotiate',
  });
  await runWinRmScripts({ ...negotiate.connection, useNtlm: true }, []);
  assert.ok(negotiate.authenticationMessages.some(({ scheme, messageType }) => scheme === 'Negotiate' && messageType === 3));

  const arrayHeaders = await serverFixture(t, false, {
    ntlm: true, advertisedSchemes: ['Negotiate', 'NTLM'],
  });
  await runWinRmScripts({ ...arrayHeaders.connection, useNtlm: true }, []);
  assert.ok(arrayHeaders.authenticationMessages.some(({ scheme, messageType }) => scheme === 'NTLM' && messageType === 3));

  const directNegotiation = await serverFixture(t, false, {
    ntlm: true, challengeStatus: 200,
  });
  await runWinRmScripts({ ...directNegotiation.connection, useNtlm: true }, []);
  assert.ok(directNegotiation.authenticationMessages.some(({ messageType }) => messageType === 1));
  assert.equal(directNegotiation.authenticationMessages.some(({ messageType }) => messageType === 3), false);
});

test('reports malformed SOAP responses and preserves command cleanup errors', async (t) => {
  const cases = [
    [{ Create: { body: '<Fault><Text>text fault</Text></Fault>' } }, /text fault/],
    [{ Create: { body: '<Fault><Message>message fault</Message></Fault>' } }, /message fault/],
    [{ Create: { body: '<WSManFault><Reason>reason fault</Reason></WSManFault>' } }, /reason fault/],
    [{ Create: { body: '<Fault></Fault>' } }, /server returned a SOAP fault/],
    [{ Create: { statusCode: 503 } }, /HTTP 503/],
    [{ Create: { statusCode: 401 } }, /HTTP 401/],
    [{ Create: { body: '<response></response>' } }, /did not include a shell identifier/],
  ];
  for (const [actionResponses, error] of cases) {
    const fixture = await serverFixture(t, false, { actionResponses });
    await assert.rejects(runWinRmScripts({ ...fixture.connection, timeoutMilliseconds: 100 }, []), error);
  }

  const noCommandId = await serverFixture(t, false, { actionResponses: { Command: { body: '<response></response>' } } });
  await assert.rejects(runWinRmScripts(noCommandId.connection, ['echo ready']), /did not include a command identifier/);

  const noExitCode = await serverFixture(t, false, {
    actionResponses: { Receive: { body: '<CommandState State="http://example.test/Done"></CommandState>' } },
  });
  await assert.rejects(runWinRmScripts(noExitCode.connection, ['echo ready']), /without an exit status/);

  const commandAndCleanupFailure = await serverFixture(t, true, {
    actionResponses: { Delete: [undefined, undefined, undefined, undefined, { statusCode: 500 }] },
  });
  await assert.rejects(runWinRmScripts(commandAndCleanupFailure.connection, ['echo ready']), /exited with status 7/);

  const cleanupOnlyFailure = await serverFixture(t, false, {
    actionResponses: { Delete: [undefined, undefined, undefined, undefined, { statusCode: 500 }] },
  });
  await assert.rejects(runWinRmScripts(cleanupOnlyFailure.connection, ['echo ready']), /HTTP 500/);
});

test('retries unavailable WinRM connections and handles quoted multi-chunk script paths', async (t) => {
  const retry = await serverFixture(t, false, { failCreateCount: Number.MAX_SAFE_INTEGER });
  await assert.rejects(
    runWinRmScripts({ ...retry.connection, timeoutMilliseconds: 1_500 }, []),
    /timed out after 1500ms/,
  );
  assert.ok(retry.actions.filter((action) => action.endsWith('/Create')).length >= 2);

  const quoted = await serverFixture(t);
  const scriptPath = 'D:\\Temp\\folder\\name "quoted"\\';
  await runWinRmScripts({ ...quoted.connection, scriptPath: `${scriptPath}%RAND%\\` }, ['x'.repeat(1_501)]);
  const command = quoted.commands.find(({ command }) => command === 'cmd.exe');
  assert.ok(command);
  assert.match(command.args[1], /\\&quot;quoted\\&quot;/);
  const append = quoted.commands.filter(({ command }) => command === 'powershell.exe')
    .map(({ args }) => Buffer.from(args.at(-1), 'base64').toString('utf16le'))
    .filter((script) => script.includes('AppendAllText'));
  assert.equal(append.length, 2);

  const duration = await serverFixture(t);
  await runWinRmScripts({ ...duration.connection, timeoutMilliseconds: 3_661_000 }, []);
  assert.ok(duration.requestBodies.every((body) => body.includes('<w:OperationTimeout>PT1H1M1S</w:OperationTimeout>')));
});

test('rejects malformed hosts and writes received command streams', async (t) => {
  const fixture = await serverFixture(t, false, {
    actionResponses: {
      Receive: {
        body: '<Stream Name="stdout">b2s=</Stream><Stream Name="stderr">ZXJy</Stream><CommandState State="http://example.test/Done"><ExitCode>0</ExitCode></CommandState>',
      },
    },
  });
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  let writtenOut = '';
  let writtenError = '';
  process.stdout.write = function (chunk, ...args) {
    if (Buffer.isBuffer(chunk) && chunk.toString() === 'ok') {
      writtenOut += 'ok';
      return true;
    }
    return stdout.call(this, chunk, ...args);
  };
  process.stderr.write = function (chunk, ...args) {
    if (Buffer.isBuffer(chunk) && chunk.toString() === 'err') {
      writtenError += 'err';
      return true;
    }
    return stderr.call(this, chunk, ...args);
  };
  try {
    await runWinRmScripts(fixture.connection, ['echo ready']);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  assert.equal(writtenOut, 'ok'.repeat(5));
  assert.equal(writtenError, 'err'.repeat(5));

  for (const host of ['bad:name', '[bad]']) {
    await assert.rejects(runWinRmScripts({ ...fixture.connection, host }, []), /Invalid URL/);
  }
});

test('uses the default timeout and formats single-unit WinRM operation timeouts', async (t) => {
  for (const [timeoutMilliseconds, expected] of [[0, 'PT5M'], [60_000, 'PT1M'], [3_600_000, 'PT1H']]) {
    const fixture = await serverFixture(t);
    await runWinRmScripts({ ...fixture.connection, timeoutMilliseconds }, []);
    assert.ok(fixture.requestBodies.every((body) => body.includes(`<w:OperationTimeout>${expected}</w:OperationTimeout>`)));
  }
});

test('handles IPv6 endpoints and HTTPS request failures', async (t) => {
  const ipv6 = await serverFixture(t);
  await assert.rejects(
    runWinRmScripts({ ...ipv6.connection, host: '::1', timeoutMilliseconds: 25 }, []),
    /timed out after 25ms/u,
  );

  const https = await serverFixture(t);
  await assert.rejects(
    runWinRmScripts({
      ...https.connection,
      https: true,
      insecure: true,
      caCert: rootCertificates[0],
      timeoutMilliseconds: 25,
    }, []),
    /timed out after 25ms/u,
  );

  const httpsWithoutCa = await serverFixture(t);
  await assert.rejects(
    runWinRmScripts({ ...httpsWithoutCa.connection, https: true, insecure: true, timeoutMilliseconds: 25 }, []),
    /timed out after 25ms/u,
  );
});

test('rejects malformed command state responses and expires very short retries', async (t) => {
  for (const body of ['<response></response>', '<CommandState></CommandState>']) {
    const fixture = await serverFixture(t, false, {
      actionResponses: { Receive: [{ body }, { statusCode: 500 }] },
    });
    await assert.rejects(runWinRmScripts(fixture.connection, ['echo ready']), /HTTP 500/u);
  }

  const retry = await serverFixture(t, false, { failCreateCount: Number.MAX_SAFE_INTEGER });
  await assert.rejects(
    runWinRmScripts({ ...retry.connection, timeoutMilliseconds: 1 }, []),
    /timed out after 1ms/u,
  );
});
