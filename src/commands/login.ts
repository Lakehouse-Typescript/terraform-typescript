import { cliName } from '../cli-name.js';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { platform } from 'node:os';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { domainToASCII } from 'node:url';
import { credentialForHost, loadTerraformCliConfiguration, type TerraformCliConfiguration } from '../providers/cli-config.js';
import { credentialLocation, removeStoredCredential, storeCredential } from '../providers/credentials-store.js';

interface LoginIO {
  message(text: string): void;
  prompt(text: string, secret?: boolean): Promise<string>;
  openBrowser(url: string): Promise<unknown>;
  fetch?: typeof fetch;
}

interface OAuthService {
  readonly client: string;
  readonly authz: URL;
  readonly token: URL;
  readonly ports?: readonly [number, number];
  readonly scopes: readonly string[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loginHostname(input: string): string {
  if (input.toLowerCase() === 'app.terraform.io/eu') return 'app.eu.terraform.io';
  const match = /^([^:/?#@\s]+)(?::([0-9]+))?$/.exec(input);
  if (!match) throw new Error('Enter a hostname, optionally followed by a port.');
  const host = domainToASCII(match[1]!).toLowerCase();
  const port = match[2] === undefined ? 443 : Number(match[2]);
  if (!host || host.length > 253 || host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The hostname is invalid.');
  return port === 443 ? host : host + ':' + port;
}

function serviceUrl(value: unknown, base: URL): URL {
  if (typeof value !== 'string' || !value) throw new Error('The host returned an invalid login service.');
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Login services must use HTTPS.');
  return url;
}

async function discoverLogin(host: string, configuration: TerraformCliConfiguration, request: typeof fetch): Promise<{
  readonly oauth?: OAuthService;
  readonly tfe?: URL;
}> {
  let url = new URL('https://' + host + '/.well-known/terraform.json');
  const origin = url.origin;
  const token = await credentialForHost(configuration, host);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await request(url, {
      redirect: 'manual', signal: AbortSignal.timeout(30_000),
      headers: { accept: 'application/json', ...(token && url.origin === origin ? { authorization: 'Bearer ' + token } : {}) },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('The service discovery redirect has no location.');
      url = serviceUrl(location, url);
      continue;
    }
    if (!response.ok) throw new Error('Service discovery for ' + host + ' failed with HTTP ' + response.status + '.');
    const data: unknown = await response.json();
    if (!record(data)) throw new Error('The host returned an invalid service discovery document.');
    const service = data['login.v1'];
    if (service !== undefined) {
      if (!record(service) || typeof service.client !== 'string' || !service.client) throw new Error('The host returned an invalid OAuth client.');
      const grants = service.grant_types ?? ['authz_code'];
      if (!Array.isArray(grants) || !grants.includes('authz_code')) throw new Error('The host does not support the authorization-code login flow.');
      let ports: readonly [number, number] | undefined;
      if (service.ports !== undefined) {
        const p = service.ports;
        if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isInteger(n) && n >= 1024 && n <= 65535) || p[0] > p[1]) {
          throw new Error('The host returned an invalid callback port range.');
        }
        ports = [p[0] as number, p[1] as number];
      }
      const scopes = Array.isArray(service.scopes) && service.scopes.every((scope) => typeof scope === 'string')
        ? service.scopes as string[] : [];
      return { oauth: { client: service.client, authz: serviceUrl(service.authz, url), token: serviceUrl(service.token, url),
        scopes, ...(ports ? { ports } : {}) } };
    }
    return typeof data['tfe.v2'] === 'string' ? { tfe: serviceUrl(data['tfe.v2'], url) } : {};
  }
  throw new Error('Service discovery exceeded the redirect limit.');
}

async function listenForCallback(server: Server, ports?: readonly [number, number]): Promise<number> {
  const first = ports ? randomInt(ports[0], ports[1] + 1) : 0;
  const count = ports ? ports[1] - ports[0] + 1 : 1;
  for (let i = 0; i < count; i += 1) {
    const port = ports ? ports[0] + (first - ports[0] + i) % count : 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
        const onListening = () => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });
      const address = server.address();
      if (address && typeof address !== 'string') return address.port;
    } catch (error) {
      if (!ports || !(typeof error === 'object' && error !== null && 'code' in error
        && (error.code === 'EADDRINUSE' || error.code === 'EACCES'))) throw error;
    }
  }
  throw new Error('No callback port is available in the range requested by the host.');
}

async function oauthToken(service: OAuthService, io: LoginIO, request: typeof fetch): Promise<string> {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let acceptCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => { acceptCode = resolve; rejectCode = reject; });
  const server = createServer((incoming, response) => {
    let url: URL;
    try { url = new URL(incoming.url ?? '/', 'http://localhost'); }
    catch { response.writeHead(400, { connection: 'close' }).end('Invalid login callback.'); return; }
    const supplied = Buffer.from(url.searchParams.get('state') ?? '');
    const expected = Buffer.from(state);
    if (incoming.method !== 'GET' || url.pathname !== '/login' || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(400, { connection: 'close' }).end('Invalid login callback.');
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      response.writeHead(400, { connection: 'close' }).end('Login was not completed.', () => rejectCode(new Error('Login was denied or cancelled.')));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      .end('Login received. You can close this window and return to the terminal.', () => acceptCode(code));
  });
  const port = await listenForCallback(server, service.ports);
  server.on('error', rejectCode);
  const timer = setTimeout(() => rejectCode(new Error('Login timed out.')), 15 * 60_000);
  timer.unref();
  try {
    const redirect = 'http://localhost:' + port + '/login';
    const authorization = new URL(service.authz);
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: service.client, redirect_uri: redirect,
      state, code_challenge: challenge, code_challenge_method: 'S256' })) authorization.searchParams.set(key, value);
    if (service.scopes.length) authorization.searchParams.set('scope', service.scopes.join(' '));
    io.message('Open this URL to complete login.\n' + authorization.href + '\n');
    void Promise.resolve().then(() => io.openBrowser(authorization.href)).catch(rejectCode);
    const code = await codePromise;
    const form = new URLSearchParams({ grant_type: 'authorization_code', redirect_uri: redirect, code, code_verifier: verifier });
    const encodedClient = new URLSearchParams({ id: service.client }).toString().slice(3);
    const basic = Buffer.from(encodedClient + ':').toString('base64');
    let response = await request(service.token, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + basic },
      body: form,
    });
    if (response.status === 400 || response.status === 401) {
      await response.body?.cancel();
      form.set('client_id', service.client);
      response = await request(service.token, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
    }
    if (!response.ok) throw new Error('The token exchange failed with HTTP ' + response.status + '.');
    const contentType = response.headers.get('content-type') ?? '';
    const data: unknown = contentType.includes('application/x-www-form-urlencoded') || contentType.includes('text/plain')
      ? Object.fromEntries(new URLSearchParams(await response.text())) : await response.json();
    if (!record(data) || typeof data.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(data.access_token)) {
      throw new Error('The host did not return a valid API token.');
    }
    return data.access_token;
  } finally {
    clearTimeout(timer);
    server.close();
    setTimeout(() => server.closeAllConnections(), 1000).unref();
  }
}

export async function performLogin(host: string, configuration: TerraformCliConfiguration, io: LoginIO): Promise<void> {
  const location = await credentialLocation(configuration, host);
  const request = io.fetch ?? fetch;
  const services = await discoverLogin(host, configuration, request);
  if (!services.oauth && !services.tfe) throw new Error('The host ' + host + ' does not support Terraform login.');
  io.message('Terraform will request an API token for ' + host + '. If successful, it will be stored in ' + location.description + '.\n');
  if ((await io.prompt('Do you want to proceed? Only yes is accepted. ')).trim().toLowerCase() !== 'yes') throw new Error('Login cancelled.');
  let token: string;
  if (services.oauth) {
    token = await oauthToken(services.oauth, io, request);
  } else {
    const service = services.tfe!;
    const tokensUrl = new URL('/app/settings/tokens?source=terraform-login', service);
    io.message('Open this URL to create an API token.\n' + tokensUrl.href + '\n');
    try { await io.openBrowser(tokensUrl.href); } catch { /* The URL remains available for manual opening. */ }
    token = (await io.prompt('Token for ' + host + ': ', true)).trim();
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Enter a valid API token.');
    const base = new URL(service);
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const response = await request(new URL('account/details', base), {
      redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { accept: 'application/vnd.api+json', authorization: 'Bearer ' + token },
    });
    if (!response.ok) throw new Error('The API token could not be verified (HTTP ' + response.status + ').');
    const account: unknown = await response.json();
    if (!record(account) || !record(account.data)) throw new Error('The host returned invalid account details.');
  }
  await storeCredential(configuration, host, token);
  io.message('Success! Terraform has obtained and saved an API token.\n');
}

function openSystemBrowser(url: string): Promise<void> {
  const command = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = platform() === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', () => resolve());
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function commandHost(args: readonly string[], command: string): { host: string; help: boolean } {
  let host: string | undefined;
  let help = false;
  for (const arg of args) {
    if (arg === '-help' || arg === '--help' || arg === '-h') help = true;
    else if (arg === '-no-color' || arg === '--no-color') continue;
    else if (command === 'login' && arg === '-input=false') throw new Error('Login requires interactive input.');
    else if (command === 'login' && arg === '-input=true') continue;
    else if (arg.startsWith('-')) throw new Error('Unknown option ' + JSON.stringify(arg) + '.');
    else if (host !== undefined) throw new Error(command + ' expects at most one hostname.');
    else host = arg;
  }
  return { host: loginHostname(host ?? 'app.terraform.io'), help };
}

export async function loginCommand(args: readonly string[]): Promise<number> {
  let reader: ReturnType<typeof createInterface> | undefined;
  try {
    const options = commandHost(args, 'login');
    if (options.help) {
      process.stdout.write(`Usage: ${cliName} login [hostname]\n\nObtain and save an API token. The default host is app.terraform.io.\n`);
      return 0;
    }
    if (process.env.TF_INPUT && /^(?:0|false|no)$/i.test(process.env.TF_INPUT)) throw new Error('Login requires interactive input.');
    const configuration = await loadTerraformCliConfiguration(process.cwd(), process.cwd(), { ignoreProviderInstallation: true });
    let silent = false;
    const output = new Writable({ write(chunk, _encoding, callback) {
      if (silent) callback();
      else process.stdout.write(chunk, callback);
    } });
    reader = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) });
    const lines = reader[Symbol.asyncIterator]();
    await performLogin(options.host, configuration, {
      message: (message) => { process.stdout.write(message); },
      openBrowser: openSystemBrowser,
      async prompt(message, secret = false) {
        process.stdout.write(message);
        silent = secret;
        try {
          const line = await lines.next();
          if (line.done) throw new Error('Input ended before login completed.');
          return line.value;
        } finally {
          silent = false;
          if (secret) process.stdout.write('\n');
        }
      },
    });
    return 0;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Login failed.') + '\n');
    return 1;
  } finally {
    reader?.close();
  }
}

export async function logoutCommand(args: readonly string[]): Promise<number> {
  try {
    const options = commandHost(args, 'logout');
    if (options.help) {
      process.stdout.write(`Usage: ${cliName} logout [hostname]\n\nRemove a locally stored API token. The default host is app.terraform.io.\n`);
      return 0;
    }
    const configuration = await loadTerraformCliConfiguration(process.cwd(), process.cwd(), { ignoreProviderInstallation: true });
    const removed = await removeStoredCredential(configuration, options.host);
    process.stdout.write(removed ? 'Success! Terraform has removed the stored API token for ' + options.host + '.\n'
      : 'No credentials for ' + options.host + ' are stored.\n');
    return 0;
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Logout failed.') + '\n');
    return 1;
  }
}
