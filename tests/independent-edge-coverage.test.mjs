import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDiagnostic } from '../dist/hcl/diagnostic.js';
import { metadataCommand } from '../dist/commands/metadata.js';
import { decodeTerraformBase64Bytes } from '../dist/runtime/text-encoding.js';
import { stringValue } from '../dist/runtime/value.js';
import { writeTerraformRemoteStateAttributes } from '../dist/state/terraform-remote-state.js';

test('formats diagnostics without a source location', () => {
  assert.equal(formatDiagnostic({ severity: 'warning', summary: 'Optional value is unused' }),
    'warning: Optional value is unused');
});

test('stops metadata option parsing at a positional argument', () => {
  const originalWrite = process.stdout.write;
  let output = '';
  process.stdout.write = (chunk) => {
    output += chunk.toString();
    return true;
  };
  try {
    assert.equal(metadataCommand(['functions', '--json', 'ignored']), 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(JSON.parse(output).format_version, '1.0');
});

test('rejects non-canonical Base64 and non-object remote state values', () => {
  assert.throws(() => decodeTerraformBase64Bytes('AB=='), /Invalid Base64 string/u);
  assert.throws(() => writeTerraformRemoteStateAttributes(stringValue('invalid state')),
    /Remote state data source has no object value/u);
});
