import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { runWinRmScripts } from '../dist/operations/winrm.js';

async function serverFixture(t, failCommand = false) {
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
      const code = failCommand && commands.at(-1)?.command === 'cmd.exe' ? 7 : 0;
      result = `<rsp:CommandState State="http://example.test/Done"><rsp:ExitCode>${code}</rsp:ExitCode></rsp:CommandState>`;
    }
    response.writeHead(200, { 'Content-Type': 'application/soap+xml' });
    response.end(`<response>${result}</response>`);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return {
    commands, actions,
    connection: {
      host: '127.0.0.1', port: server.address().port, username: 'fixture', password: 'fixture',
      timeoutMilliseconds: 30_000, scriptPath: 'C:/Temp/terraform_%RAND%.cmd',
      https: false, insecure: false, caCert: '', useNtlm: false,
    },
  };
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
