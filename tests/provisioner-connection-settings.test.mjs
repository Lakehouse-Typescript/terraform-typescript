import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHcl } from '../dist/hcl/parser.js';
import { runResourceProvisioners, validateResourceProvisionerConfig } from '../dist/operations/provisioners.js';
import { encodeDynamicValue } from '../dist/providers/dynamic-value.js';
import { dynamicType, objectValue } from '../dist/runtime/value.js';

const scope = encodeDynamicValue(objectValue(new Map()), dynamicType).msgpack.toString('base64');
const self = objectValue(new Map());

function block(connectionLines, provisionerLines = ['provisioner "remote-exec" { inline = ["echo ready"] }']) {
  const parsed = parseHcl([
    'resource "terraform_data" "example" {',
    'connection {',
    ...connectionLines.map((line) => '  ' + line),
    '}',
    ...provisionerLines,
    '}',
  ].join('\n'));
  assert.deepEqual(parsed.diagnostics, []);
  const result = parsed.body.items[0];
  assert.equal(result.kind, 'block');
  validateResourceProvisionerConfig(result);
  return result;
}

async function run(resource) {
  await runResourceProvisioners(
    { directory: process.cwd() },
    resource,
    scope,
    'terraform_data.example',
    self,
    'create',
  );
}

test('validates SSH and WinRM connection settings before opening a session', async () => {
  const cases = [
    [['type = "http"', 'host = "example.test"'], /connection type.*not supported/],
    [['type = "ssh"'], /requires host/],
    [['host = "example.test"', 'port = 0'], /port must be between/],
    [['host = "example.test"', 'port = "22"'], /must be a number/],
    [['host = "example.test"', 'target_platform = "macos"'], /target_platform/],
    [['host = "example.test"', 'agent = "true"'], /agent.*must be a boolean/],
    [['host = "example.test"', 'certificate = "certificate"'], /certificates require a private_key/],
    [['host = "example.test"', 'bastion_host = "bastion.test"', 'bastion_certificate = "certificate"'], /bastion certificates require a bastion_private_key or private_key/],
    [['host = "example.test"', 'timeout = "-1s"', 'bastion_host = "bastion.test"', 'bastion_certificate = "certificate"'], /bastion certificates require a bastion_private_key or private_key/],
    [['host = "example.test"', 'timeout = "+1s"', 'bastion_host = "bastion.test"', 'bastion_certificate = "certificate"'], /bastion certificates require a bastion_private_key or private_key/],
    [['host = "example.test"', 'timeout = "not-a-duration"', 'bastion_host = "bastion.test"', 'bastion_certificate = "certificate"'], /bastion certificates require a bastion_private_key or private_key/],
    [['host = "example.test"', 'timeout = "3000000000h"', 'bastion_host = "bastion.test"', 'bastion_certificate = "certificate"'], /bastion certificates require a bastion_private_key or private_key/],
    [['host = "example.test"', 'unsupported = true'], /not supported yet/],
    [['host = "example.test"', 'metadata {}'], /Unsupported nested/],
    [['host = "example.test"', 'bastion_host = "bastion.test"', 'bastion_port = 0'], /bastion port/],
    [['host = "example.test"', 'proxy_host = "proxy.test"'], /proxy_port/],
    [['host = "example.test"', 'proxy_host = "proxy.test"', 'proxy_port = 8080', 'proxy_scheme = "socks4"'], /proxy_scheme/],
    [['type = "winrm"', 'host = "example.test"', 'https = true', 'port = 0'], /WinRM connection port/],
    [['type = "winrm"', 'host = "example.test"', 'use_ntlm = "true"'], /use_ntlm.*must be a boolean/],
  ];

  for (const [connection, expected] of cases) {
    await assert.rejects(run(block(connection)), expected, connection.join(', '));
  }
});

test('accepts WinRM defaults and validates remote script values before connecting', async () => {
  const resource = block(
    ['type = "winrm"', 'host = "example.test"', 'https = true', 'insecure = true', 'use_ntlm = true'],
    ['provisioner "remote-exec" {', '  script = ""', '}'],
  );
  await assert.rejects(run(resource), /script path must be a non-empty string/);
});

