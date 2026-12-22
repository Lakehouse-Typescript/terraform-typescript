import assert from 'node:assert/strict';
import test from 'node:test';
import { writeZipArchive } from '../dist/files/zip-write.js';
import { TERRAFORM_CORE_VERSION } from '../dist/version.js';
import {
  isTerraformPlanArchive,
  MAX_TERRAFORM_PLAN_BYTES,
  planBytes,
  planInteger,
  planMessages,
  planString,
  readPlanMessage,
  readTerraformPlanArchive,
} from '../dist/operations/terraform-plan-archive.js';

function varint(value) {
  const bytes = [];
  let remaining = BigInt(value);
  while (remaining > 0x7fn) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return bytes;
}

function planMessage(format = 3, version = TERRAFORM_CORE_VERSION) {
  const versionBytes = Buffer.from(version);
  return Buffer.from([8, ...varint(format), 0x72, ...varint(versionBytes.length), ...versionBytes]);
}

function archive({ omit = [], extras = [], plan = planMessage() } = {}) {
  const entries = new Map([
    ['tfplan', plan],
    ['tfstate', Buffer.from('{"version":4}')],
    ['tfstate-prev', Buffer.from('{}')],
    ['tfconfig/modules.json', Buffer.from('[{"Key":""}]')],
    ['README.txt', Buffer.from('ignored')],
    ...extras,
  ]);
  for (const name of omit) entries.delete(name);
  return writeZipArchive(entries);
}

function replaceFilename(bytes, previous, replacement) {
  const source = Buffer.from(previous);
  const target = Buffer.from(replacement);
  assert.equal(source.length, target.length);
  let count = 0;
  for (let offset = bytes.indexOf(source); offset !== -1; offset = bytes.indexOf(source, offset + source.length)) {
    target.copy(bytes, offset);
    count += 1;
  }
  assert.equal(count, 2, 'expected the filename in both ZIP headers');
}

function setEncrypted(bytes) {
  const local = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.notEqual(local, -1);
  assert.notEqual(central, -1);
  bytes.writeUInt16LE(bytes.readUInt16LE(local + 6) | 1, local + 6);
  bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 1, central + 8);
}

function setFirstUncompressedSize(bytes, size) {
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.notEqual(central, -1);
  bytes.writeUInt32LE(size, central + 24);
}

test('recognizes valid archives and ignores unrelated entries', async () => {
  const bytes = archive({ extras: [['tfconfig/m-/main.tf', Buffer.from('resource "x" "y" {}')]] });
  assert.equal(isTerraformPlanArchive(bytes), true);
  assert.equal(isTerraformPlanArchive(Buffer.alloc(0)), false);
  assert.equal(isTerraformPlanArchive(Buffer.from([0x50, 0x4b, 0x03, 0x04])), true);
  const result = await readTerraformPlanArchive(bytes);
  assert.equal(result.state, '{"version":4}');
  assert.equal(result.files.has('README.txt'), false);
  assert.equal(result.files.has('tfconfig/m-/main.tf'), true);
  assert.equal(planInteger(result.message, 1), 3);
  assert.equal(planString(result.message, 14), TERRAFORM_CORE_VERSION);
});

test('rejects excessive archive entries and invalid ZIP filenames', () => {
  const tooManyEntries = new Map(Array.from({ length: 0x10000 }, (_, index) => [`file-${index}`, Buffer.alloc(0)]));
  assert.throws(() => writeZipArchive(tooManyEntries), /too many entries/);

  for (const name of ['', '/absolute', 'nested//file', './file', 'nested/../file', 'nested\\file', 'bad\0file']) {
    assert.throws(() => writeZipArchive(new Map([[name, Buffer.alloc(0)]])), /invalid filename/);
  }
  assert.throws(() => writeZipArchive(new Map([['x'.repeat(0x10000), Buffer.alloc(0)]])), /ZIP32 size limit/);
});

test('requires complete archives with supported Terraform plan versions', async () => {
  for (const name of ['tfplan', 'tfstate', 'tfstate-prev', 'tfconfig/modules.json']) {
    await assert.rejects(readTerraformPlanArchive(archive({ omit: [name] })), /not a complete Terraform plan/);
  }
  await assert.rejects(readTerraformPlanArchive(archive({ plan: planMessage(2) })), /format version is unsupported/);
  await assert.rejects(readTerraformPlanArchive(archive({ plan: planMessage(3, '1.17.2') })), /created by version 1\.17\.2/);
});

test('rejects unsafe, duplicate, oversized, and encrypted archive entries', async () => {
  const unsafe = archive({ extras: [['tfconfig/a/extra.tf', Buffer.from('x')]] });
  replaceFilename(unsafe, 'tfconfig/a/extra.tf', 'tfconfig/./extra.tf');
  await assert.rejects(readTerraformPlanArchive(unsafe), /invalid or duplicate entry/);

  const duplicate = archive({ extras: [['ufplan', planMessage()]] });
  replaceFilename(duplicate, 'ufplan', 'tfplan');
  await assert.rejects(readTerraformPlanArchive(duplicate), /invalid or duplicate entry/);

  const oversized = archive();
  setFirstUncompressedSize(oversized, MAX_TERRAFORM_PLAN_BYTES + 1);
  await assert.rejects(readTerraformPlanArchive(oversized), /too large or encrypted/);

  const encrypted = archive();
  setEncrypted(encrypted);
  await assert.rejects(readTerraformPlanArchive(encrypted), /too large or encrypted/);
});

test('parses supported protobuf wire values and rejects malformed fields', () => {
  const child = Buffer.from([8, 1]);
  const bytes = Buffer.from([
    8, 3,
    18, 1, 65,
    25, 1, 2, 3, 4, 5, 6, 7, 8,
    37, 9, 10, 11, 12,
    42, child.length, ...child,
  ]);
  const parsed = readPlanMessage(bytes);
  assert.equal(planInteger(parsed, 1), 3);
  assert.deepEqual(planBytes(parsed, 2), [Buffer.from('A')]);
  assert.equal(planString(parsed, 2), 'A');
  assert.equal(planInteger(parsed, 3), 0);
  assert.equal(planInteger(parsed, 4), 0);
  assert.equal(planString(parsed, 99), '');
  assert.deepEqual(planMessages(parsed, 5).map((message) => planInteger(message, 1)), [1]);
  assert.deepEqual(planBytes(new Map([[1, [2n, Buffer.from('B')]]]), 1), [Buffer.from('B')]);
  assert.equal(planInteger(new Map([[1, [Buffer.from('B')]]]), 1), 0);
  assert.throws(() => planMessages(new Map([[1, [Buffer.from([0])]]]), 1));

  const tooLargeFieldNumber = varint((0x20000000n << 3n) | 0n);
  const tooLargeLength = [...varint((1n << 53n) + 1n)];
  const malformed = [
    [0],
    [8, ...Array(10).fill(0x80)],
    [10, 0x80],
    [0x0e],
    [0x0f],
    [10, 5, 1],
    [9, 1, 2],
    [13, 1],
    tooLargeFieldNumber,
    [10, ...tooLargeLength],
  ];
  for (const input of malformed) assert.throws(() => readPlanMessage(Buffer.from(input)));
});
