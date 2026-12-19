import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { loginHostname, performLogin } from '../dist/commands/login.js';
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
  await storeCredential(await load(), 'example.test', 'fixture-token');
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
});
