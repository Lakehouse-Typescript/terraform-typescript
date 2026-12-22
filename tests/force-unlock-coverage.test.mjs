import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t, configuration = '') {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-force-unlock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'main.tf'), configuration);
  return directory;
}

function run(directory, args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      CHECKPOINT_DISABLE: '1',
      TF_IN_AUTOMATION: '1',
      NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
  return result;
}

function runAsync(directory, args, expectedStatus = 0) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: directory,
      env: {
        ...process.env,
        CHECKPOINT_DISABLE: '1',
        TF_IN_AUTOMATION: '1',
        NO_COLOR: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => {
      try {
        assert.equal(status, expectedStatus, stdout + stderr);
        resolve({ stdout, stderr });
      } catch (error) {
        reject(error);
      }
    });
  });
}

function runTerminal(directory, args, input, expectedStatus = 0) {
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const command = [process.execPath, cli, ...args].map(quote).join(' ');
  return new Promise((resolve, reject) => {
    const child = spawn('script', ['-qec', command, '/dev/null'], {
      cwd: directory,
      env: {
        ...process.env,
        CHECKPOINT_DISABLE: '1',
        TF_IN_AUTOMATION: '1',
        NO_COLOR: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (status) => {
      try {
        assert.equal(status, expectedStatus, stdout + stderr);
        resolve({ stdout, stderr });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(input);
  });
}

test('force-unlock validates arguments and backend lock support', (t) => {
  const local = fixture(t);
  assert.match(run(local, ['force-unlock'], 1).stderr, /Usage: terraform-ts force-unlock/);
  assert.match(run(local, ['force-unlock', '-unknown', 'lock'], 1).stderr, /Unknown force-unlock option/);
  assert.match(run(local, ['force-unlock', 'one', 'two'], 1).stderr, /Usage: terraform-ts force-unlock/);
  assert.match(run(local, ['force-unlock', '-force', 'lock'], 1).stderr,
    /Local state locks cannot be force-unlocked/);

  const pg = fixture(t, `terraform {
  backend "pg" {
    connection_string = "postgres://user:password@localhost/terraform"
  }
}
`);
  assert.match(run(pg, ['force-unlock', '-force', 'lock'], 1).stderr, /released by their owning database session/);

  const s3 = fixture(t, `terraform {
  backend "s3" {
    bucket = "state"
    key = "terraform.tfstate"
    region = "us-east-1"
  }
}
`);
  assert.match(run(s3, ['force-unlock', '-force', 'lock'], 1).stderr, /S3 state locking is not enabled/);

  const http = fixture(t, `terraform {
  backend "http" {
    address = "http://127.0.0.1:1/state"
  }
}
`);
  assert.match(run(http, ['force-unlock', '-force', 'lock'], 1).stderr, /does not configure an unlock_address/);
});

test('force-unlock requires confirmation and submits HTTP unlock requests', async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(200);
      response.end();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const backend = `terraform {
  backend "http" {
    address = "http://127.0.0.1:${address.port}/state"
    unlock_address = "http://127.0.0.1:${address.port}/unlock"
    retry_max = 0
  }
}
`;
  const directory = fixture(t, backend);

  assert.match((await runAsync(directory, ['force-unlock', 'lock'], 1)).stderr,
    /needs confirmation.*Re-run with -force/);
  if (process.platform === 'linux') {
    const declined = await runTerminal(directory, ['force-unlock', 'lock'], 'no\n', 1);
    assert.match(declined.stdout + declined.stderr, /Force unlock was declined/);
    assert.deepEqual(requests, []);
    const unlocked = await runTerminal(directory, ['force-unlock', 'lock'], 'yes\n');
    assert.match(unlocked.stdout, /State lock "lock" was removed/);
  } else {
    const unlocked = await runAsync(directory, ['force-unlock', '-force', 'lock']);
    assert.match(unlocked.stdout, /State lock "lock" was removed/);
  }
  assert.deepEqual(requests, [{ method: 'UNLOCK', url: '/unlock', body: '{"ID":"lock"}' }]);
});

test('force-unlock reports configuration diagnostics before resolving state', (t) => {
  const invalid = fixture(t, 'resource {\n');
  assert.match(run(invalid, ['force-unlock', '-force', 'lock'], 1).stderr, /Expected closing brace/);
});
