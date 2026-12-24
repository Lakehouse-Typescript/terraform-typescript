import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { loginCommand, loginHostname, logoutCommand, performLogin } from '../dist/commands/login.js';
import { credentialFromHelper, credentialsFilePath, loadTerraformCliConfiguration } from '../dist/providers/cli-config.js';
import { removeStoredCredential, storeCredential } from '../dist/providers/credentials-store.js';

async function isolatedHome(t, config = '') {
  const directory = await mkdtemp(join(tmpdir(), 'terraform-login-test-'));
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'TF_CLI_CONFIG_FILE', 'TF_TOKEN_example_test'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.APPDATA = directory;
  process.env.TF_CLI_CONFIG_FILE = join(directory, 'cli.tfrc');
  delete process.env.TF_TOKEN_example_test;
  await writeFile(process.env.TF_CLI_CONFIG_FILE, config);
  t.after(async () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const load = () => loadTerraformCliConfiguration(directory, directory, { ignoreProviderInstallation: true });
  return { directory, load };
}

test('normalizes login hostnames and rejects URL components', () => {
  assert.equal(loginHostname('EXAMPLE.test:443'), 'example.test');
  assert.equal(loginHostname('例え.jp:8443'), 'xn--r8jz45g.jp:8443');
  assert.equal(loginHostname('app.terraform.io/eu'), 'app.eu.terraform.io');
  for (const host of ['https://example.test', 'example.test/path', 'a@b', 'bad host', 'example.test:0', 'example.test:65536']) {
    assert.throws(() => loginHostname(host), undefined, host);
  }
});

test('OAuth validates callback state and exchanges a PKCE verifier before saving', async (t) => {
  const { load } = await isolatedHome(t);
  const configuration = await load();
  let authorization;
  let exchanges = 0;
  await performLogin('example.test', configuration, {
    message() {},
    async prompt() { return 'yes'; },
    async openBrowser(value) {
      authorization = new URL(value);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', 'wrong');
      callback.searchParams.set('code', 'fixture-code');
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      assert.equal((await fetch(callback)).status, 200);
    },
    async fetch(url, options) {
      if (new URL(url).pathname === '/.well-known/terraform.json') {
        return Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } });
      }
      assert.equal(new URL(url).pathname, '/token');
      assert.equal(options.method, 'POST');
      const body = options.body;
      assert.equal(body.get('code'), 'fixture-code');
      assert.equal(body.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'),
        authorization.searchParams.get('code_challenge'));
      exchanges += 1;
      if (exchanges === 1) {
        assert.equal(options.headers.authorization, 'Basic ' + Buffer.from('fixture-client:').toString('base64'));
        return new Response(null, { status: 401 });
      }
      assert.equal(body.get('client_id'), 'fixture-client');
      return new Response('access_token=fixture-access-token', { headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    },
  });
  assert.equal(exchanges, 2);
  const document = JSON.parse(await readFile(credentialsFilePath(), 'utf8'));
  assert.deepEqual(document.credentials['example.test'], { token: 'fixture-access-token' });
  if (process.platform !== 'win32') assert.equal((await stat(credentialsFilePath())).mode & 0o777, 0o600);
});

test('a denied OAuth callback leaves credentials untouched', async (t) => {
  const { load } = await isolatedHome(t);
  const configuration = await load();
  await assert.rejects(performLogin('example.test', configuration, {
    message() {},
    async prompt() { return 'yes'; },
    async openBrowser(value) {
      const authorization = new URL(value);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.searchParams.set('error', 'access_denied');
      assert.equal((await fetch(callback)).status, 400);
    },
    async fetch() {
      return Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } });
    },
  }), /denied or cancelled/);
  await assert.rejects(readFile(credentialsFilePath()), { code: 'ENOENT' });
});

test('discovery redirects never forward credentials to another origin', async (t) => {
  const { load } = await isolatedHome(t);
  await storeCredential(await load(), 'example.test', 'fixture-token');
  const seen = [];
  await assert.rejects(performLogin('example.test', await load(), {
    message() {},
    async prompt() { return 'no'; },
    async openBrowser() {},
    async fetch(url, options) {
      seen.push([new URL(url).origin, options.headers.authorization]);
      return seen.length === 1
        ? new Response(null, { status: 302, headers: { location: 'https://other.test/discovery' } })
        : Response.json({ 'tfe.v2': '/api/v2/' });
    },
  }), /cancelled/);
  assert.deepEqual(seen, [['https://example.test', 'Bearer fixture-token'], ['https://other.test', undefined]]);
});

test('manual token login verifies the account before storing', async (t) => {
  const { load } = await isolatedHome(t);
  const configuration = await load();
  const prompts = [];
  const requests = [];
  const io = {
    message() {},
    async prompt(_message, secret) { prompts.push(Boolean(secret)); return secret ? ' fixture-token ' : 'yes'; },
    async openBrowser(url) { assert.equal(new URL(url).pathname, '/app/settings/tokens'); },
    async fetch(url, options) {
      requests.push(new URL(url).pathname);
      if (requests.length === 1) return Response.json({ 'tfe.v2': '/api/v2/' });
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      return Response.json({ data: { type: 'users', attributes: { username: 'fixture' } } });
    },
  };
  await performLogin('example.test', configuration, io);
  assert.deepEqual(prompts, [false, true]);
  assert.deepEqual(requests, ['/.well-known/terraform.json', '/api/v2/account/details']);
  assert.equal(JSON.parse(await readFile(credentialsFilePath(), 'utf8')).credentials['example.test'].token, 'fixture-token');
  const updated = await load();
  assert.equal(await removeStoredCredential(updated, 'example.test'), true);
  assert.equal(await removeStoredCredential(await load(), 'example.test'), false);
});

test('failed verification and cancelled login leave credentials untouched', async (t) => {
  const { load } = await isolatedHome(t);
  const configuration = await load();
  const io = {
    message() {},
    async prompt(_message, secret) { return secret ? 'fixture-invalid-token' : 'yes'; },
    async openBrowser() {},
    async fetch(url) {
      return new URL(url).pathname === '/.well-known/terraform.json'
        ? Response.json({ 'tfe.v2': '/api/v2/' }) : new Response(null, { status: 401 });
    },
  };
  await assert.rejects(performLogin('example.test', configuration, io), /could not be verified/);
  await assert.rejects(readFile(credentialsFilePath()), { code: 'ENOENT' });
  await assert.rejects(performLogin('example.test', configuration, { ...io, async prompt() { return 'no'; } }), /cancelled/);
});

test('manual login continues without a browser and rejects invalid tokens and account details', async (t) => {
  const { load } = await isolatedHome(t);
  const service = async (url) => new URL(url).pathname === '/.well-known/terraform.json'
    ? Response.json({ 'tfe.v2': '/api/v2' })
    : Response.json({ data: 'invalid account' });

  await assert.rejects(performLogin('example.test', await load(), {
    message() {},
    async prompt(_message, secret) { return secret ? 'invalid token with spaces' : 'yes'; },
    async openBrowser() { throw new Error('browser could not start'); },
    async fetch(url) { return service(url); },
  }), /Enter a valid API token/);

  await assert.rejects(performLogin('example.test', await load(), {
    message() {},
    async prompt(_message, secret) { return secret ? 'fixture-token' : 'yes'; },
    async openBrowser() { throw new Error('browser could not start'); },
    async fetch(url) { return service(url); },
  }), /invalid account details/);
});

test('rejects malformed discovery documents and OAuth service settings', async (t) => {
  const { load } = await isolatedHome(t);
  const cases = [
    [new Response(null, { status: 503 }), /failed with HTTP 503/],
    [Response.json(null), /invalid service discovery document/],
    [Response.json({}), /does not support Terraform login/],
    [Response.json({ 'login.v1': [] }), /invalid OAuth client/],
    [Response.json({ 'login.v1': { client: '', authz: '/authorize', token: '/token' } }), /invalid OAuth client/],
    [Response.json({ 'login.v1': { client: 'client', grant_types: ['client_credentials'] } }), /does not support the authorization-code/],
    [Response.json({ 'login.v1': { client: 'client', authz: '', token: '/token' } }), /invalid login service/],
    [Response.json({ 'login.v1': { client: 'client', ports: [5000] } }), /invalid callback port range/],
    [Response.json({ 'login.v1': { client: 'client', ports: [5001, 5000] } }), /invalid callback port range/],
    [Response.json({ 'login.v1': { client: 'client', authz: 'http://auth.example/authorize', token: '/token' } }), /must use HTTPS/],
    [Response.json({ 'login.v1': { client: 'client', authz: 'https://user:secret@auth.example/authorize', token: '/token' } }), /must use HTTPS/],
    [Response.json({ 'login.v1': { client: 'client', authz: 'https://[', token: '/token' } }), /Invalid URL/],
    [Response.json({ 'login.v1': { client: 'client', authz: 'https://[', token: '/token' } }), /Invalid URL/],
    [Response.json({ 'tfe.v2': 'http://example.test/api/v2/' }), /must use HTTPS/],
  ];
  for (const [response, message] of cases) {
    await assert.rejects(performLogin('example.test', await load(), {
      message() {},
      async prompt() { return 'yes'; },
      async openBrowser() {},
      async fetch() { return response; },
    }), message);
  }
});

test('rejects redirects without locations, insecure redirects, and redirect loops', async (t) => {
  const { load } = await isolatedHome(t);
  const noLocation = await load();
  await assert.rejects(performLogin('example.test', noLocation, {
    message() {}, async prompt() { return 'yes'; }, async openBrowser() {},
    async fetch() { return new Response('redirect body', { status: 302 }); },
  }), /redirect has no location/);

  const insecure = await load();
  await assert.rejects(performLogin('example.test', insecure, {
    message() {}, async prompt() { return 'yes'; }, async openBrowser() {},
    async fetch() { return new Response(null, { status: 302, headers: { location: 'http://other.test/discovery' } }); },
  }), /must use HTTPS/);

  let redirects = 0;
  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; }, async openBrowser() {},
    async fetch() {
      redirects += 1;
      return new Response(null, { status: 302, headers: { location: 'https://example.test/discovery' } });
    },
  }), /exceeded the redirect limit/);
  assert.equal(redirects, 6);
});

test('validates configured callback ports and exchanges OAuth JSON tokens with scopes', async (t) => {
  const { load } = await isolatedHome(t);
  const occupied = createServer();
  await new Promise((resolve, reject) => {
    occupied.once('error', reject);
    occupied.listen(0, '127.0.0.1', resolve);
  });
  const occupiedAddress = occupied.address();
  assert.ok(occupiedAddress && typeof occupiedAddress !== 'string');
  t.after(() => new Promise((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve())));
  const occupiedPort = occupiedAddress.port;
  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; }, async openBrowser() {},
    async fetch() {
      return Response.json({ 'login.v1': {
        client: 'fixture-client', authz: '/authorize', token: '/token', ports: [occupiedPort, occupiedPort],
      } });
    },
  }), /No callback port is available/);

  const available = createServer();
  await new Promise((resolve, reject) => {
    available.once('error', reject);
    available.listen(0, '127.0.0.1', resolve);
  });
  const availableAddress = available.address();
  assert.ok(availableAddress && typeof availableAddress !== 'string');
  const availablePort = availableAddress.port;
  await new Promise((resolve, reject) => available.close((error) => error ? reject(error) : resolve()));

  let authorization;
  let exchanges = 0;
  await performLogin('example.test', await load(), {
    message() {},
    async prompt() { return 'yes'; },
    async openBrowser(value) {
      authorization = new URL(value);
      assert.equal(authorization.searchParams.get('scope'), 'state:read');
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      assert.equal(Number(callback.port), availablePort);
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.searchParams.set('code', 'fixture-code');
      assert.equal((await fetch(callback)).status, 200);
    },
    async fetch(url, options) {
      if (new URL(url).pathname === '/.well-known/terraform.json') {
        return Response.json({ 'login.v1': {
          client: 'fixture-client', authz: '/authorize', token: '/token',
          grant_types: ['authz_code'], scopes: ['state:read'], ports: [availablePort, availablePort],
        } });
      }
      assert.equal(options.method, 'POST');
      exchanges += 1;
      if (exchanges === 1) return new Response('retry without client authentication', { status: 400 });
      assert.equal(options.headers.authorization, undefined);
      assert.equal(options.body.get('client_id'), 'fixture-client');
      return {
        ok: true,
        status: 200,
        headers: { get() { return null; } },
        async json() { return { access_token: 'fixture-json-token' }; },
      };
    },
  });
  assert.equal(exchanges, 2);
  assert.equal(JSON.parse(await readFile(credentialsFilePath(), 'utf8')).credentials['example.test'].token, 'fixture-json-token');
});

test('rejects invalid OAuth callbacks and browser launch failures', async (t) => {
  const { load } = await isolatedHome(t);
  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; },
    async openBrowser(value) {
      const authorization = new URL(value);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.pathname = '/unexpected';
      assert.equal((await fetch(callback)).status, 400);
      callback.pathname = '/login';
      assert.equal((await fetch(callback, { method: 'POST' })).status, 400);
      callback.searchParams.delete('state');
      assert.equal((await fetch(callback)).status, 400);
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      assert.equal((await fetch(callback)).status, 400);
    },
    async fetch() {
      return Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } });
    },
  }), /denied or cancelled/);

  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; },
    async openBrowser() { throw new Error('browser could not start'); },
    async fetch(url) {
      return new URL(url).pathname === '/.well-known/terraform.json'
        ? Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } })
        : Response.json({ access_token: 'unused' });
    },
  }), /browser could not start/);

  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; },
    async openBrowser(value) {
      const authorization = new URL(value);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.searchParams.set('code', 'fixture-code');
      assert.equal((await fetch(callback)).status, 200);
    },
    async fetch(url) {
      return new URL(url).pathname === '/.well-known/terraform.json'
        ? Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } })
        : Response.json({ access_token: 'invalid token' });
    },
  }), /valid API token/);

  await assert.rejects(performLogin('example.test', await load(), {
    message() {}, async prompt() { return 'yes'; },
    async openBrowser(value) {
      const authorization = new URL(value);
      const callback = new URL(authorization.searchParams.get('redirect_uri'));
      callback.hostname = '127.0.0.1';
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.searchParams.set('code', 'fixture-code');
      assert.equal((await fetch(callback)).status, 200);
    },
    async fetch(url) {
      return new URL(url).pathname === '/.well-known/terraform.json'
        ? Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } })
        : new Response(null, { status: 502 });
    },
  }), /token exchange failed with HTTP 502/);
});

test('concurrent stores preserve other hosts and manual configuration stays intact', async (t) => {
  const { load } = await isolatedHome(t, 'credentials "manual.test" { token = "fixture-manual" }\n');
  const configuration = await load();
  await assert.rejects(storeCredential(configuration, 'manual.test', 'fixture-new'), /configured/);
  await assert.rejects(removeStoredCredential(configuration, 'manual.test'), /configured/);
  await Promise.all(Array.from({ length: 12 }, (_, index) => storeCredential(configuration, 'host' + index + '.test', 'fixture-' + index)));
  const document = JSON.parse(await readFile(credentialsFilePath(), 'utf8'));
  assert.equal(Object.keys(document.credentials).length, 12);
  assert.equal(document.credentials['host11.test'].token, 'fixture-11');
});

test('rejects malformed stored credential files and removes mixed-case hosts', async (t) => {
  const { directory, load } = await isolatedHome(t);
  await mkdir(join(directory, '.terraform.d'), { recursive: true });
  await writeFile(credentialsFilePath(), JSON.stringify({ credentials: { 'EXAMPLE.TEST': { token: 'old-token' } } }));
  const configuration = await load();
  await assert.rejects(storeCredential(configuration, 'example.test', '  '), /must have a value/u);
  assert.equal(await removeStoredCredential(configuration, 'example.test'), true);
  assert.deepEqual(JSON.parse(await readFile(credentialsFilePath(), 'utf8')).credentials, {});

  for (const contents of ['{', JSON.stringify({ credentials: [] })]) {
    await writeFile(credentialsFilePath(), contents);
    await assert.rejects(storeCredential(configuration, 'example.test', 'new-token'), /Unable to read credentials/u);
  }
});

test('reports when another process holds the credentials lock', async (t) => {
  const { directory, load } = await isolatedHome(t);
  await mkdir(join(directory, '.terraform.d'), { recursive: true });
  await writeFile(credentialsFilePath() + '.lock', 'held by another process');
  const configuration = await load();
  await assert.rejects(storeCredential(configuration, 'example.test', 'fixture-token'), /Could not acquire the credentials file lock/u);
  await rm(credentialsFilePath() + '.lock', { force: true });
});

test('credentials helpers receive store, get and forget operations', { skip: process.platform === 'win32' }, async (t) => {
  const { directory, load } = await isolatedHome(t, 'credentials_helper "fixture" {}\n');
  const plugins = join(directory, '.terraform.d', 'plugins');
  await mkdir(plugins, { recursive: true });
  const helper = join(plugins, 'terraform-credentials-fixture');
  const saved = join(directory, 'helper-data.json');
  await writeFile(helper, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const file = ' + JSON.stringify(saved) + ';',
    "const verb = process.argv.at(-2);",
    "if (verb === 'store') fs.writeFileSync(file, fs.readFileSync(0));",
    "if (verb === 'get') process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file) : '{}');",
    "if (verb === 'forget' && fs.existsSync(file)) fs.unlinkSync(file);",
  ].join('\n') + '\n');
  await chmod(helper, 0o755);
  const configuration = await load();
  assert.equal(await removeStoredCredential(configuration, 'missing.test'), false);
  await storeCredential(configuration, 'example.test', 'fixture-helper-token');
  assert.equal(await credentialFromHelper(configuration, 'example.test'), 'fixture-helper-token');
  assert.equal(await removeStoredCredential(configuration, 'example.test'), true);
  assert.equal(await credentialFromHelper(configuration, 'example.test'), undefined);
});

test('CLI exposes login and logout with isolated credential storage', async (t) => {
  const { load } = await isolatedHome(t);
  const run = (...args) => spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, ...args], {
    encoding: 'utf8', env: process.env, timeout: 15_000,
  });
  assert.match(run('login', '-help').stdout, /Usage: terraform-ts login/);
  assert.equal(run('login', '-input=false').status, 1);
  assert.match(run('login', '-input=true', '--help', '--no-color').stdout, /Usage: terraform-ts login/);
  assert.equal(run('login', '-unknown').status, 1);
  assert.equal(run('login', 'example.test', 'other.test').status, 1);
  await storeCredential(await load(), 'example.test', 'fixture-token');
  assert.match(run('logout', '--no-color', '--help').stdout, /Usage: terraform-ts logout/);
  assert.equal(run('logout', '-unknown').status, 1);
  assert.equal(run('logout', 'example.test', 'other.test').status, 1);
  const logout = run('logout', 'example.test');
  assert.equal(logout.status, 0, logout.stderr);
  assert.match(logout.stdout, /removed the stored API token/);
  assert.match(run('logout', 'example.test').stdout, /No credentials/);
});

test('CLI completes a token-page login without printing the token', { skip: process.platform !== 'linux' }, async (t) => {
  const { directory } = await isolatedHome(t);
  const preload = join(directory, 'transport.mjs');
  await writeFile(preload, [
    "globalThis.fetch = async (url, options) => {",
    "  const path = new URL(url).pathname;",
    "  if (path === '/.well-known/terraform.json') return Response.json({ 'tfe.v2': '/api/v2/' });",
    "  if (path === '/api/v2/account/details' && options.headers.authorization === 'Bearer fixture-cli-token')",
    "    return Response.json({ data: { type: 'users' } });",
    "  return new Response(null, { status: 401 });",
    "};",
  ].join('\n'));
  const browser = join(directory, 'xdg-open');
  await writeFile(browser, '#!/bin/sh\nexit 0\n');
  await chmod(browser, 0o755);
  const result = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href, new URL('../dist/cli.js', import.meta.url).pathname, 'login', 'example.test',
  ], {
    input: 'yes\nfixture-cli-token\n', encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, PATH: directory },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.match(result.stdout, /obtained and saved/);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-cli-token/);
  assert.equal(JSON.parse(await readFile(credentialsFilePath(), 'utf8')).credentials['example.test'].token, 'fixture-cli-token');

  const endedInput = spawnSync(process.execPath, [
    '--import', pathToFileURL(preload).href, new URL('../dist/cli.js', import.meta.url).pathname, 'login', 'example.test',
  ], {
    input: '', encoding: 'utf8', timeout: 15_000,
    env: { ...process.env, PATH: directory },
  });
  assert.equal(endedInput.status, 1, endedInput.stderr);
  assert.match(endedInput.stderr, /Input ended before login completed/);
});

test('login checks the interactive-input environment and reports non-error failures', async (t) => {
  await isolatedHome(t);
  const previousInput = process.env.TF_INPUT;
  const previousFetch = globalThis.fetch;
  const previousWrite = process.stderr.write;
  const writes = [];
  try {
    process.env.TF_INPUT = 'false';
    process.stderr.write = function captureFailure(chunk) {
      writes.push(String(chunk));
      return true;
    };
    assert.equal(await loginCommand([]), 1);
    assert.match(writes.join(''), /requires interactive input/);

    delete process.env.TF_INPUT;
    globalThis.fetch = async () => { throw 'network unavailable'; };
    writes.length = 0;
    assert.equal(await loginCommand([]), 1);
    assert.match(writes.join(''), /Login failed/);
  } finally {
    process.stderr.write = previousWrite;
    globalThis.fetch = previousFetch;
    if (previousInput === undefined) delete process.env.TF_INPUT;
    else process.env.TF_INPUT = previousInput;
  }
});

test('interactive login renders confirmation and hides the API token', async (t) => {
  const { directory } = await isolatedHome(t);
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  const chunks = [];
  const output = {
    isTTY: true,
    write(chunk, callback) {
      chunks.push(String(chunk));
      callback?.();
      return true;
    },
  };
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
  const previousFetch = globalThis.fetch;
  const previousPath = process.env.PATH;
  const browser = join(directory, 'xdg-open');
  await writeFile(browser, '#!/bin/sh\nexit 0\n');
  await chmod(browser, 0o755);
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  Object.defineProperty(process, 'stdout', { configurable: true, value: output });
  process.env.PATH = directory + (previousPath ? ':' + previousPath : '');
  globalThis.fetch = async (url) => new URL(url).pathname === '/.well-known/terraform.json'
    ? Response.json({ 'tfe.v2': '/api/v2/' })
    : Response.json({ data: { type: 'users' } });
  try {
    const waitForOutput = async (pattern) => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (pattern.test(chunks.join(''))) return;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.match(chunks.join(''), pattern);
    };
    const login = loginCommand(['example.test']);
    await waitForOutput(/Do you want to proceed/);
    input.write('yes\n');
    await waitForOutput(/Token for example\.test: /);
    input.end('fixture-tty-token\n');
    assert.equal(await login, 0);
    assert.match(chunks.join(''), /yes/);
    assert.doesNotMatch(chunks.join(''), /fixture-tty-token/);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    Object.defineProperty(process, 'stdin', stdinDescriptor);
    Object.defineProperty(process, 'stdout', stdoutDescriptor);
  }
});

test('login retries callback ports after access errors and reports an exhausted range', async (t) => {
  const { load } = await isolatedHome(t);
  const originalListen = Server.prototype.listen;
  let attempts = 0;
  Server.prototype.listen = function denyCallbackPort() {
    attempts += 1;
    const error = Object.assign(new Error('callback port denied'), { code: 'EACCES' });
    setImmediate(() => this.emit('error', error));
    return this;
  };
  try {
    await assert.rejects(performLogin('example.test', await load(), {
      message() {},
      async prompt() { return 'yes'; },
      async openBrowser() {},
      async fetch(url) {
        if (new URL(url).pathname === '/.well-known/terraform.json') {
          return Response.json({ 'login.v1': {
            client: 'fixture-client', authz: '/authorize', token: '/token', ports: [1024, 1024],
          } });
        }
        throw new Error('the callback listener should fail before token exchange');
      },
    }), /No callback port is available/u);
  } finally {
    Server.prototype.listen = originalListen;
  }
  assert.equal(attempts, 1);
});

test('login preserves unexpected callback listener errors', async (t) => {
  const { load } = await isolatedHome(t);
  const originalListen = Server.prototype.listen;
  Server.prototype.listen = function failCallbackPort() {
    throw Object.assign(new Error('callback network unavailable'), { code: 'EADDRNOTAVAIL' });
  };
  try {
    await assert.rejects(performLogin('example.test', await load(), {
      message() {},
      async prompt() { return 'yes'; },
      async openBrowser() {},
      async fetch(url) {
        if (new URL(url).pathname === '/.well-known/terraform.json') {
          return Response.json({ 'login.v1': {
            client: 'fixture-client', authz: '/authorize', token: '/token', ports: [1024, 1024],
          } });
        }
        throw new Error('the callback listener should fail before token exchange');
      },
    }), /callback network unavailable/u);
  } finally {
    Server.prototype.listen = originalListen;
  }
});

test('logout reports non-error output failures', async (t) => {
  await isolatedHome(t);
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  let errorOutput = '';
  process.stdout.write = () => { throw 'output stream failed'; };
  process.stderr.write = (chunk) => { errorOutput += String(chunk); return true; };
  try {
    assert.equal(await logoutCommand(['example.test']), 1);
  } finally {
    process.stdout.write = originalStdoutWrite;
    process.stderr.write = originalStderrWrite;
  }
  assert.match(errorOutput, /Logout failed/u);
});

test('login keeps a thrown diagnostic output failure observable', async (t) => {
  await isolatedHome(t);
  const originalWrite = process.stderr.write;
  process.stderr.write = () => { throw 'diagnostic stream failed'; };
  try {
    await assert.rejects(loginCommand(['-unknown']), (error) => error === 'diagnostic stream failed');
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('login selects the macOS and Windows browser commands', { skip: process.platform === 'win32' }, async (t) => {
  const { directory } = await isolatedHome(t);
  const calls = join(directory, 'browser-calls');
  for (const command of ['open', 'rundll32.exe']) {
    const executable = join(directory, command);
    await writeFile(executable, '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$LOGIN_BROWSER_CALLS"\n');
    await chmod(executable, 0o755);
  }
  const require = createRequire(import.meta.url);
  const os = require('node:os');
  const originalPlatform = os.platform;
  const previousFetch = globalThis.fetch;
  const previousPath = process.env.PATH;
  const previousCalls = process.env.LOGIN_BROWSER_CALLS;
  process.env.PATH = directory + (previousPath ? ':' + previousPath : '');
  process.env.LOGIN_BROWSER_CALLS = calls;
  globalThis.fetch = async (url) => new URL(url).pathname === '/.well-known/terraform.json'
    ? Response.json({ 'tfe.v2': '/api/v2/' })
    : Response.json({ data: { type: 'users' } });

  const runLogin = async (host, token) => {
    const input = new PassThrough();
    input.isTTY = false;
    const chunks = [];
    const output = { isTTY: false, write(chunk, callback) { chunks.push(String(chunk)); callback?.(); return true; } };
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, 'stdout');
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    Object.defineProperty(process, 'stdout', { configurable: true, value: output });
    try {
      const waitForOutput = async (pattern) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (pattern.test(chunks.join(''))) return;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        assert.match(chunks.join(''), pattern);
      };
      const login = loginCommand([host]);
      await waitForOutput(/Do you want to proceed/);
      input.write('yes\n');
      await waitForOutput(new RegExp('Token for ' + host.replaceAll('.', '\\.') + ': '));
      input.end(token + '\n');
      assert.equal(await login, 0);
    } finally {
      Object.defineProperty(process, 'stdin', stdinDescriptor);
      Object.defineProperty(process, 'stdout', stdoutDescriptor);
    }
  };

  try {
    os.platform = () => 'darwin';
    syncBuiltinESMExports();
    await runLogin('macos.example', 'macos-token');
    os.platform = () => 'win32';
    syncBuiltinESMExports();
    await runLogin('windows.example', 'windows-token');
  } finally {
    os.platform = originalPlatform;
    syncBuiltinESMExports();
    globalThis.fetch = previousFetch;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCalls === undefined) delete process.env.LOGIN_BROWSER_CALLS;
    else process.env.LOGIN_BROWSER_CALLS = previousCalls;
  }
  const lines = (await readFile(calls, 'utf8')).trim().split('\n');
  assert.equal(lines[0], 'https://macos.example/app/settings/tokens?source=terraform-login');
  assert.equal(lines[1], 'url.dll,FileProtocolHandler');
  assert.equal(lines[2], 'https://windows.example/app/settings/tokens?source=terraform-login');
});

test('OAuth callback parsing handles absent and invalid request URLs', async (t) => {
  const { load } = await isolatedHome(t);
  const require = createRequire(import.meta.url);
  const http = require('node:http');
  const originalCreateServer = http.createServer;
  const servers = [];
  const statuses = [];
  http.createServer = (handler) => {
    class CallbackServer extends EventEmitter {
      constructor(callback) { super(); this.handler = callback; }
      listen() {
        setImmediate(() => this.emit('listening'));
        return this;
      }
      address() { return { port: 23456 }; }
      close() {}
      closeAllConnections() {}
    }
    const server = new CallbackServer(handler);
    servers.push(server);
    return server;
  };
  syncBuiltinESMExports();
  try {
    await performLogin('example.test', await load(), {
      message() {},
      async prompt() { return 'yes'; },
      async fetch(url) {
        if (new URL(url).pathname === '/.well-known/terraform.json') {
          return Response.json({ 'login.v1': { client: 'fixture-client', authz: '/authorize', token: '/token' } });
        }
        return Response.json({ access_token: 'fixture-callback-token' });
      },
      async openBrowser(value) {
        const authorization = new URL(value);
        const callbackServer = servers.at(-1);
        const respond = () => ({
          writeHead(status) { statuses.push(status); return this; },
          end(_body, callback) { callback?.(); return this; },
        });
        callbackServer.handler({ method: 'GET', url: undefined }, respond());
        callbackServer.handler({ method: 'GET', url: Symbol('invalid') }, respond());
        const callback = new URL(authorization.searchParams.get('redirect_uri'));
        callback.hostname = '127.0.0.1';
        callback.searchParams.set('state', authorization.searchParams.get('state'));
        callback.searchParams.set('code', 'fixture-code');
        callbackServer.handler({ method: 'GET', url: callback.pathname + callback.search }, respond());
      },
    });
  } finally {
    http.createServer = originalCreateServer;
    syncBuiltinESMExports();
  }
  assert.deepEqual(statuses, [400, 400, 200]);
});
