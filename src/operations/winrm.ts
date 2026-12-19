import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

export interface WinRmConnection {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly timeoutMilliseconds: number;
  readonly scriptPath: string;
  readonly https: boolean;
  readonly insecure: boolean;
  readonly caCert: string;
  readonly useNtlm: boolean;
}

const SHELL_RESOURCE = 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/cmd';
const TRANSFER_CREATE = 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Create';
const TRANSFER_DELETE = 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Delete';
const SHELL_COMMAND = 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Command';
const SHELL_RECEIVE = 'http://schemas.microsoft.com/wbem/wsman/1/windows/shell/Receive';
const NTLM_FLAGS = 0x00000001 | 0x00000200 | 0x00008000 | 0x00080000 | 0x00800000 | 0x20000000 | 0x80000000;
const NTLM_SIGNATURE = Buffer.from('NTLMSSP\0', 'ascii');
const DEFAULT_TIMEOUT = 300_000;

export async function runWinRmScripts(connection: WinRmConnection, scripts: readonly string[]): Promise<void> {
  const client = new WinRmClient(connection);
  try {
    await client.connectWithRetry();
    for (const content of scripts) {
      const random = randomInt(100_000_000, 1_000_000_000).toString();
      const scriptPath = connection.scriptPath.replaceAll('%RAND%', random);
      validateScriptPath(scriptPath);
      const encodedPath = `${scriptPath}.${random}.b64`;
      try {
        await uploadScript(client, scriptPath, encodedPath, content);
        await client.runCommand(['cmd.exe', '/C', quoteWindowsArgument(scriptPath)]);
      } finally {
        await client.runPowerShell(
          `Remove-Item -LiteralPath ${psQuote(scriptPath)},${psQuote(encodedPath)} -Force -ErrorAction SilentlyContinue`,
        ).catch(() => undefined);
      }
    }
  } finally {
    client.close();
  }
}

async function uploadScript(
  client: WinRmClient,
  scriptPath: string,
  encodedPath: string,
  content: string,
): Promise<void> {
  const encoded = Buffer.from(content, 'utf8').toString('base64');
  await client.runPowerShell(`[IO.File]::WriteAllText(${psQuote(encodedPath)}, '')`);
  for (let offset = 0; offset < encoded.length; offset += 2_000) {
    const chunk = encoded.slice(offset, offset + 2_000);
    await client.runPowerShell(`[IO.File]::AppendAllText(${psQuote(encodedPath)}, ${psQuote(chunk)})`);
  }
  const writeScript = [
    `$bytes = [Convert]::FromBase64String([IO.File]::ReadAllText(${psQuote(encodedPath)}))`,
    `[IO.File]::WriteAllBytes(${psQuote(scriptPath)}, $bytes)`,
    `[IO.File]::Delete(${psQuote(encodedPath)})`,
  ].join('; ');
  await client.runPowerShell(writeScript);
}

function validateScriptPath(path: string): void {
  const normalized = path.replaceAll('\\', '/').toLowerCase();
  if (normalized.startsWith('c:/windows/temp')) {
    throw new Error('Using the C:\\Windows\\Temp folder is not supported for WinRM script_path.');
  }
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteWindowsArgument(value: string): string {
  let result = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === '\\') {
      backslashes += 1;
    } else if (character === '"') {
      result += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      result += '\\'.repeat(backslashes) + character;
      backslashes = 0;
    }
  }
  return `${result}${'\\'.repeat(backslashes * 2)}"`;
}

class WinRmClient {
  private readonly endpoint: URL;
  private readonly agent: http.Agent | https.Agent;
  private readonly timeoutMilliseconds: number;

  constructor(private readonly connection: WinRmConnection) {
    const hostname = connection.host.includes(':') && !connection.host.startsWith('[')
      ? `[${connection.host}]`
      : connection.host;
    this.endpoint = new URL(`${connection.https ? 'https' : 'http'}://${hostname}:${connection.port}/wsman`);
    this.timeoutMilliseconds = connection.timeoutMilliseconds > 0
      ? connection.timeoutMilliseconds
      : DEFAULT_TIMEOUT;
    this.agent = connection.https
      ? new https.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1, rejectUnauthorized: !connection.insecure, ...(connection.caCert ? { ca: connection.caCert } : {}) })
      : new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  }

  close(): void {
    this.agent.destroy();
  }

  async connectWithRetry(): Promise<void> {
    const deadline = Date.now() + this.timeoutMilliseconds;
    let delay = 0;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const shellId = await this.createShell();
        await this.deleteShell(shellId);
        return;
      } catch (error) {
        lastError = error;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        delay = delay === 0 ? 1_000 : Math.min(delay * 2, 20_000);
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, Math.min(delay, remaining)));
      }
    }
    throw new Error(`WinRM connection to ${this.endpoint.host} timed out after ${this.timeoutMilliseconds}ms: ${errorMessage(lastError)}`);
  }

  async runCommand(arguments_: readonly string[]): Promise<void> {
    if (arguments_.length === 0) throw new Error('WinRM commands must include an executable.');
    const shellId = await this.createShell();
    let commandError: unknown;
    try {
      const commandId = await this.startCommand(shellId, arguments_);
      await this.receiveCommand(shellId, commandId);
    } catch (error) {
      commandError = error;
    }
    try {
      await this.deleteShell(shellId);
    } catch (error) {
      if (!commandError) commandError = error;
    }
    if (commandError) throw commandError;
  }

  async runPowerShell(script: string): Promise<void> {
    const wrapped = `$ErrorActionPreference = 'Stop'; try { ${script} } catch { [Console]::Error.WriteLine($_); exit 1 }`;
    const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
    await this.runCommand([
      'powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
    ]);
  }

  private async createShell(): Promise<string> {
    const response = await this.send(TRANSFER_CREATE, undefined,
      '<rsp:Shell><rsp:InputStreams>stdin</rsp:InputStreams><rsp:OutputStreams>stdout stderr</rsp:OutputStreams></rsp:Shell>',
      '<w:OptionSet><w:Option Name="WINRS_NOPROFILE">FALSE</w:Option><w:Option Name="WINRS_CODEPAGE">65001</w:Option></w:OptionSet>');
    const shellId = elementText(response, 'ShellId');
    if (!shellId) throw new Error('WinRM CreateShell response did not include a shell identifier.');
    return shellId;
  }

  private async deleteShell(shellId: string): Promise<void> {
    await this.send(TRANSFER_DELETE, shellId, '');
  }

  private async startCommand(shellId: string, arguments_: readonly string[]): Promise<string> {
    const command = xmlEscape(arguments_[0]!);
    const argumentElements = arguments_.slice(1).map((argument) => `<rsp:Arguments>${xmlEscape(argument)}</rsp:Arguments>`).join('');
    const response = await this.send(
      SHELL_COMMAND,
      shellId,
      `<rsp:CommandLine><rsp:Command>${command}</rsp:Command>${argumentElements}</rsp:CommandLine>`,
      '<w:OptionSet><w:Option Name="WINRS_CONSOLEMODE_STDIN">TRUE</w:Option><w:Option Name="WINRS_SKIP_CMD_SHELL">FALSE</w:Option></w:OptionSet>',
    );
    const commandId = elementText(response, 'CommandId');
    if (!commandId) throw new Error('WinRM Command response did not include a command identifier.');
    return commandId;
  }

  private async receiveCommand(shellId: string, commandId: string): Promise<void> {
    let completed = false;
    let exitCode: number | undefined;
    while (!completed) {
      const response = await this.send(
        SHELL_RECEIVE,
        shellId,
        `<rsp:Receive><rsp:DesiredStream CommandId="${xmlEscape(commandId)}">stdout stderr</rsp:DesiredStream></rsp:Receive>`,
      );
      for (const stream of response.matchAll(/<(?:[\w.-]+:)?Stream\b([^>]*)>([\s\S]*?)<\/(?:[\w.-]+:)?Stream>/g)) {
        const name = xmlAttribute(stream[1]!, 'Name');
        const bytes = Buffer.from(stream[2]!.replace(/\s+/g, ''), 'base64');
        if (name === 'stdout') process.stdout.write(bytes);
        else if (name === 'stderr') process.stderr.write(bytes);
      }
      const commandState = response.match(/<(?:[\w.-]+:)?CommandState\b([^>]*?)(?:\s*\/\s*>|>([\s\S]*?)<\/(?:[\w.-]+:)?CommandState>)/);
      const state = commandState ? xmlAttribute(commandState[1]!, 'State') : undefined;
      if (state?.endsWith('/Done')) {
        completed = true;
        const code = commandState?.[2] ? elementText(commandState[2], 'ExitCode') : undefined;
        if (code === undefined) throw new Error('The WinRM command completed without an exit status.');
        exitCode = Number(code);
      }
    }
    if (exitCode !== undefined && exitCode !== 0) {
      throw new Error(`The remote Windows command exited with status ${exitCode}.`);
    }
  }

  private async send(
    action: string,
    shellId: string | undefined,
    body: string,
    optionSet = '',
  ): Promise<string> {
    const selector = shellId
      ? `<w:SelectorSet><w:Selector Name="ShellId">${xmlEscape(shellId)}</w:Selector></w:SelectorSet>`
      : '';
    const envelope = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"',
      ' xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing"',
      ' xmlns:w="http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd"',
      ' xmlns:rsp="http://schemas.microsoft.com/wbem/wsman/1/windows/shell">',
      '<s:Header>',
      `<a:To s:mustUnderstand="true">${xmlEscape(this.endpoint.toString())}</a:To>`,
      `<w:ResourceURI s:mustUnderstand="true">${SHELL_RESOURCE}</w:ResourceURI>`,
      '<a:ReplyTo><a:Address s:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>',
      `<a:Action s:mustUnderstand="true">${action}</a:Action>`,
      '<w:MaxEnvelopeSize s:mustUnderstand="true">153600</w:MaxEnvelopeSize>',
      `<a:MessageID>uuid:${randomUUID()}</a:MessageID>`,
      `<w:OperationTimeout>${durationIso(this.timeoutMilliseconds)}</w:OperationTimeout>`,
      '<w:Locale xml:lang="en-US" s:mustUnderstand="false"/>',
      '<w:DataLocale xml:lang="en-US" s:mustUnderstand="false"/>',
      optionSet,
      selector,
      '</s:Header>',
      `<s:Body>${body}</s:Body>`,
      '</s:Envelope>',
    ].join('');
    const response = await this.authenticatedRequest(envelope);
    const fault = soapFault(response.body.toString('utf8'));
    if (response.statusCode < 200 || response.statusCode >= 300 || fault) {
      throw new Error(fault ?? `WinRM request failed with HTTP ${response.statusCode}.`);
    }
    return response.body.toString('utf8');
  }

  private async authenticatedRequest(body: string): Promise<HttpResult> {
    if (!this.connection.useNtlm) {
      const token = Buffer.from(`${this.connection.username}:${this.connection.password}`, 'utf8').toString('base64');
      return this.rawRequest(body, `Basic ${token}`);
    }
    const anonymous = await this.rawRequest(body);
    if (anonymous.statusCode !== 401) return anonymous;
    const advertised = ntlmAuthHeaders(anonymous.headers);
    const initialScheme = advertised.find((item) => item.scheme === 'NTLM')
      ?? advertised.find((item) => item.scheme === 'Negotiate');
    if (!initialScheme) return anonymous;

    const negotiate = await this.rawRequest(body, `${initialScheme.scheme} ${createNtlmNegotiate().toString('base64')}`);
    if (negotiate.statusCode !== 401) return negotiate;
    const challengeHeader = ntlmAuthHeaders(negotiate.headers).find((item) => item.token !== undefined);
    if (!challengeHeader?.token) return negotiate;
    const challenge = Buffer.from(challengeHeader.token, 'base64');
    if (challenge.length < 48 || !challenge.subarray(0, 8).equals(NTLM_SIGNATURE)) {
      throw new Error('The WinRM server returned an invalid NTLM challenge.');
    }
    const authenticate = createNtlmAuthenticate(challenge, this.connection.username, this.connection.password);
    return this.rawRequest(body, `${challengeHeader.scheme} ${authenticate.toString('base64')}`);
  }

  private rawRequest(body: string, authorization?: string): Promise<HttpResult> {
    return new Promise((resolvePromise, rejectPromise) => {
      const requestOptions = {
        method: 'POST',
        agent: this.agent,
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          'Content-Type': 'application/soap+xml;charset=UTF-8',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'terraform-typescript',
        },
        ...(this.connection.https ? { rejectUnauthorized: !this.connection.insecure, ...(this.connection.caCert ? { ca: this.connection.caCert } : {}) } : {}),
      };
      const request = this.connection.https
        ? https.request(this.endpoint, requestOptions, (response) => readResponse(response, resolvePromise, rejectPromise))
        : http.request(this.endpoint, requestOptions, (response) => readResponse(response, resolvePromise, rejectPromise));
      request.once('error', rejectPromise);
      request.setTimeout(this.timeoutMilliseconds, () => request.destroy(new Error(`WinRM request timed out after ${this.timeoutMilliseconds}ms.`)));
      request.end(body);
    });
  }
}

interface HttpResult {
  readonly statusCode: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

function readResponse(
  response: http.IncomingMessage,
  resolvePromise: (result: HttpResult) => void,
  rejectPromise: (error: Error) => void,
): void {
  const chunks: Buffer[] = [];
  response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  response.once('error', rejectPromise);
  response.once('aborted', () => rejectPromise(new Error('The WinRM server closed the response before it was complete.')));
  response.once('end', () => resolvePromise({
    statusCode: response.statusCode ?? 0,
    headers: response.headers,
    body: Buffer.concat(chunks),
  }));
}

function ntlmAuthHeaders(headers: IncomingHttpHeaders): { scheme: 'NTLM' | 'Negotiate'; token?: string }[] {
  const header = headers['www-authenticate'];
  const values = Array.isArray(header) ? header : header ? [header] : [];
  const result: { scheme: 'NTLM' | 'Negotiate'; token?: string }[] = [];
  for (const value of values) {
    for (const match of value.matchAll(/(?:^|,\s*)(NTLM|Negotiate)(?:\s+([A-Za-z0-9+/=]+))?/gi)) {
      result.push({ scheme: match[1]!.toLowerCase() === 'ntlm' ? 'NTLM' : 'Negotiate', ...(match[2] ? { token: match[2] } : {}) });
    }
  }
  return result;
}

function createNtlmNegotiate(): Buffer {
  const message = Buffer.alloc(40);
  NTLM_SIGNATURE.copy(message, 0);
  message.writeUInt32LE(1, 8);
  message.writeUInt32LE(NTLM_FLAGS >>> 0, 12);
  writeSecurityBuffer(message, 16, 40, 0);
  writeSecurityBuffer(message, 24, 40, 0);
  message[32] = 6;
  message[33] = 1;
  message.writeUInt16LE(7601, 34);
  message[39] = 15;
  return message;
}

function createNtlmAuthenticate(challenge: Buffer, username: string, password: string): Buffer {
  if (!challenge.subarray(0, 8).equals(NTLM_SIGNATURE) || challenge.readUInt32LE(8) !== 2 || challenge.length < 48) {
    throw new Error('The WinRM server returned an invalid NTLM challenge.');
  }
  const flags = challenge.readUInt32LE(20);
  if ((flags & 0x00000080) !== 0) throw new Error('The WinRM server requested NTLMv1 authentication, which is not supported.');
  if ((flags & 0x40000000) !== 0) throw new Error('The WinRM server requested NTLM key exchange, which is not supported.');
  const serverChallenge = challenge.subarray(24, 32);
  const targetInfoLength = challenge.readUInt16LE(40);
  const targetInfoOffset = challenge.readUInt32LE(44);
  const targetInfoEnd = targetInfoOffset + targetInfoLength;
  if (targetInfoEnd > challenge.length) throw new Error('The WinRM server returned an invalid NTLM target information block.');
  let targetInfo = Buffer.from(challenge.subarray(targetInfoOffset, targetInfoEnd));
  if (targetInfo.length < 4 || targetInfo.readUInt16LE(targetInfo.length - 4) !== 0) {
    targetInfo = Buffer.concat([targetInfo, Buffer.from([0, 0, 0, 0])]);
  }

  const { user, domain } = splitNtlmUsername(username);
  const ntHash = md4(Buffer.from(password, 'utf16le'));
  const responseKey = hmacMd5(ntHash, Buffer.from(`${user.toUpperCase()}${domain}`, 'utf16le'));
  const clientChallenge = randomBytes(8);
  const timestamp = targetInfoTimestamp(targetInfo) ?? fileTimeNow();
  const blob = Buffer.concat([
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    timestamp,
    clientChallenge,
    Buffer.from([0, 0, 0, 0]),
    targetInfo,
  ]);
  const proof = hmacMd5(responseKey, Buffer.concat([serverChallenge, blob]));
  const ntResponse = Buffer.concat([proof, blob]);
  const lmResponse = targetInfoLength === 0
    ? Buffer.concat([hmacMd5(responseKey, Buffer.concat([serverChallenge, clientChallenge])), clientChallenge])
    : Buffer.alloc(0);
  const sessionBaseKey = hmacMd5(responseKey, proof);
  const domainBytes = Buffer.from(domain, 'utf16le');
  const userBytes = Buffer.from(user, 'utf16le');
  const workstation = Buffer.alloc(0);
  const sessionKey = Buffer.alloc(0);
  const micRequired = (targetInfoFlags(targetInfo) & 0x00000002) !== 0;
  const headerLength = micRequired ? 80 : 64;
  const payloads = [lmResponse, ntResponse, domainBytes, userBytes, workstation, sessionKey];
  const message = Buffer.alloc(headerLength + payloads.reduce((sum, part) => sum + part.length, 0));
  NTLM_SIGNATURE.copy(message, 0);
  message.writeUInt32LE(3, 8);
  let offset = headerLength;
  for (let index = 0; index < payloads.length; index += 1) {
    const payload = payloads[index]!;
    writeSecurityBuffer(message, 12 + index * 8, offset, payload.length);
    payload.copy(message, offset);
    offset += payload.length;
  }
  message.writeUInt32LE((flags & ~0x02000000) >>> 0, 60);
  if (micRequired) {
    const mic = hmacMd5(sessionBaseKey, Buffer.concat([createNtlmNegotiate(), challenge, message]));
    mic.copy(message, 64);
  }
  return message;
}

function writeSecurityBuffer(message: Buffer, fieldOffset: number, payloadOffset: number, length: number): void {
  message.writeUInt16LE(length, fieldOffset);
  message.writeUInt16LE(length, fieldOffset + 2);
  message.writeUInt32LE(payloadOffset, fieldOffset + 4);
}

function splitNtlmUsername(username: string): { user: string; domain: string } {
  const slash = username.lastIndexOf('\\');
  if (slash >= 0) return { domain: username.slice(0, slash), user: username.slice(slash + 1) };
  return { user: username, domain: '' };
}

function targetInfoTimestamp(targetInfo: Buffer): Buffer | undefined {
  for (const pair of parseAvPairs(targetInfo)) if (pair.id === 7 && pair.value.length === 8) return pair.value;
  return undefined;
}

function targetInfoFlags(targetInfo: Buffer): number {
  for (const pair of parseAvPairs(targetInfo)) if (pair.id === 6 && pair.value.length === 4) return pair.value.readUInt32LE(0);
  return 0;
}

function parseAvPairs(targetInfo: Buffer): { id: number; value: Buffer }[] {
  const pairs: { id: number; value: Buffer }[] = [];
  let offset = 0;
  while (offset + 4 <= targetInfo.length) {
    const id = targetInfo.readUInt16LE(offset);
    const length = targetInfo.readUInt16LE(offset + 2);
    offset += 4;
    if (id === 0) break;
    if (offset + length > targetInfo.length) throw new Error('The WinRM server returned malformed NTLM target information.');
    pairs.push({ id, value: targetInfo.subarray(offset, offset + length) });
    offset += length;
  }
  return pairs;
}

function fileTimeNow(): Buffer {
  const fileTime = BigInt(Date.now() + 11_644_473_600_000) * 10_000n;
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigUInt64LE(fileTime);
  return timestamp;
}

function hmacMd5(key: Buffer, message: Buffer): Buffer {
  return createHmac('md5', key).update(message).digest();
}

function md4(message: Buffer): Buffer {
  const paddedLength = Math.ceil((message.length + 9) / 64) * 64;
  const padded = Buffer.alloc(paddedLength);
  message.copy(padded);
  padded[message.length] = 0x80;
  padded.writeBigUInt64LE(BigInt(message.length) * 8n, paddedLength - 8);
  const initial = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  const wordOrders = [
    Array.from({ length: 16 }, (_, index) => index),
    [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15],
    [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15],
  ];
  const rotations = [[3, 7, 11, 19], [3, 5, 9, 13], [3, 9, 11, 15]];
  for (let blockOffset = 0; blockOffset < padded.length; blockOffset += 64) {
    const words = Array.from({ length: 16 }, (_, index) => padded.readUInt32LE(blockOffset + index * 4));
    const state = [...initial];
    for (let round = 0; round < 3; round += 1) {
      const order = wordOrders[round]!;
      const shifts = rotations[round]!;
      for (let step = 0; step < 16; step += 1) {
        const target = [0, 3, 2, 1][step % 4]!;
        const x = state[(target + 1) % 4]!;
        const y = state[(target + 2) % 4]!;
        const z = state[(target + 3) % 4]!;
        const mix = round === 0
          ? (x & y) | (~x & z)
          : round === 1 ? (x & y) | (x & z) | (y & z) : x ^ y ^ z;
        const constant = round === 1 ? 0x5a827999 : round === 2 ? 0x6ed9eba1 : 0;
        const sum = (state[target]! + mix + words[order[step]!]! + constant) >>> 0;
        state[target] = ((sum << shifts[step % 4]!) | (sum >>> (32 - shifts[step % 4]!))) >>> 0;
      }
    }
    for (let index = 0; index < 4; index += 1) initial[index] = (initial[index]! + state[index]!) >>> 0;
  }
  const digest = Buffer.alloc(16);
  initial.forEach((word, index) => digest.writeUInt32LE(word, index * 4));
  return digest;
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function xmlUnescape(value: string): string {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
}

function elementText(xml: string, name: string): string | undefined {
  const match = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${name}>`).exec(xml);
  return match ? xmlUnescape(match[1]!.trim()) : undefined;
}

function xmlAttribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`).exec(attributes);
  return match ? xmlUnescape(match[2]!) : undefined;
}

function soapFault(xml: string): string | undefined {
  if (!/<(?:[\w.-]+:)?Fault\b/.test(xml) && !/<(?:[\w.-]+:)?WSManFault\b/.test(xml)) return undefined;
  const message = elementText(xml, 'Text') ?? elementText(xml, 'Message') ?? elementText(xml, 'Reason') ?? 'The WinRM server returned a SOAP fault.';
  return `WinRM fault: ${message}`;
}

function durationIso(milliseconds: number): string {
  const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remaining = seconds % 60;
  return `PT${hours ? `${hours}H` : ''}${minutes ? `${minutes}M` : ''}${remaining ? `${remaining}S` : ''}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
