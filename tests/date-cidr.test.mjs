import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseHclExpression } from '../dist/hcl/parser.js';
import { cidrHost, cidrNetmask, cidrSubnet, cidrSubnets, parseTerraformCidr } from '../dist/runtime/cidr.js';
import { addTerraformTime, compareTerraformTimes, formatTerraformDate, parseTerraformTimestamp } from '../dist/runtime/date-time.js';
import { evaluateExpression } from '../dist/runtime/evaluator.js';

test('formats timestamps and compares instants across offsets and leap days', () => {
  const timestamp = '2000-02-29T13:04:05.123456789+05:30';
  assert.equal(formatTerraformDate('YYYY YY M MM MMM MMMM D DD EEE EEEE h hh H HH aa AA m mm s ss Z ZZZ ZZZZ ZZZZZ', timestamp),
    '2000 00 2 02 Feb February 29 29 Tue Tuesday 13 13 1 01 pm PM 4 04 5 05 +05:30 +0530 +0530 +05:30');
  assert.equal(formatTerraformDate("YYYY-MM-DD'T'hh:mm:ssZ ''", '2024-01-01T00:00:00-00:00'), "2024-01-01T00:00:00Z '");
  assert.equal(formatTerraformDate("'it''s' EEEE", '1900-03-01T00:00:00Z'), "it's Thursday");
  assert.equal(compareTerraformTimes('2024-01-01T05:30:00+05:30', '2024-01-01T00:00:00Z'), 0);
  assert.equal(compareTerraformTimes('2024-01-01T00:00:00.000000001Z', '2024-01-01T00:00:00Z'), 1);
  assert.equal(compareTerraformTimes('2024-01-01T0:00:00,1+24:60', '2024-01-01T00:00:00Z'), -1);
  assert.equal(parseTerraformTimestamp(timestamp).nanosecond, 123456789);
});

test('adds Go durations across calendar boundaries and validates inputs', () => {
  const cases = [
    ['2024-02-28T23:59:59Z', '1s', '2024-02-29T00:00:00Z'],
    ['1900-02-28T23:59:59Z', '1s', '1900-03-01T00:00:00Z'],
    ['2024-01-01T00:00:00+05:30', '-1h30m', '2023-12-31T22:30:00+05:30'],
    ['2024-01-01T00:00:00-00:00', '+0', '2024-01-01T00:00:00Z'],
    ['2024-01-01T00:00:00.999999999Z', '1ns', '2024-01-01T00:00:01Z'],
    ['2024-01-01T00:00:00Z', '.5s500ms', '2024-01-01T00:00:01Z'],
    ['2024-01-01T00:00:00Z', '1us1µs1μs', '2024-01-01T00:00:00Z'],
    ['0000-01-01T00:00:00Z', '-1s', '-0001-12-31T23:59:59Z'],
  ];
  for (const [timestamp, duration, expected] of cases) assert.equal(addTerraformTime(timestamp, duration), expected);
  for (const timestamp of ['2023-02-29T00:00:00Z', '2024-00-01T00:00:00Z', '2024-01-01T24:00:00Z',
    '2024-01-01T00:60:00Z', '2024-01-01T00:00:60Z', '2024-01-01T00:00:00+24:00',
    '2024-01-01T00:00:00,5Z', '2024-01-01T0:00:00Z', '']) {
    assert.throws(() => parseTerraformTimestamp(timestamp), undefined, timestamp);
  }
  for (const duration of ['', '+', '.', '1', '1d', '1s-', '999999999999999999h']) {
    assert.throws(() => addTerraformTime('2024-01-01T00:00:00Z', duration), undefined, duration);
  }
  for (const format of ['Y', 'MMMMM', 'D DDD', 'E', 'hhh', 'H HHH', 'a', 'mmm', 'sss', 'ZZ', "'open", 'Q']) {
    assert.throws(() => formatTerraformDate(format, '2024-01-01T00:00:00Z'), undefined, format);
  }
});

test('calculates IPv4, IPv6 and mapped address ranges', () => {
  assert.deepEqual(parseTerraformCidr('010.0.0.12/24'), { address: 0x0a000000n, width: 32, prefixLength: 24, family: 4 });
  assert.equal(cidrHost('10.0.0.12/24', 0n), '10.0.0.0');
  assert.equal(cidrHost('10.0.0.12/24', -1n), '10.0.0.255');
  assert.equal(cidrHost('2001:db8::/64', 0x1234n), '2001:db8::1234');
  assert.equal(cidrHost('::ffff:192.0.2.0/120', 1n), '0:1::ffff:c000:200');
  assert.equal(cidrNetmask('10.1.2.3/20'), '255.255.240.0');
  assert.equal(cidrNetmask('::ffff:192.0.2.0/120'), 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ff00');
  assert.equal(cidrSubnet('10.0.0.0/8', 2n, 3n), '10.192.0.0/10');
  assert.equal(cidrSubnet('10.0.0.0/8', -1n, 0n), '10.0.0.0/7');
  assert.equal(cidrSubnet('10.0.0.0/8', 2n, -1n), '0.64.0.0/10');
  assert.equal(cidrSubnet('::ffff:192.0.2.0/120', 1n, 1n), '192.0.2.128/25');
  assert.equal(cidrSubnet('0.0.0.0/0', -1n, 0n), '<nil>');
  assert.deepEqual(cidrSubnets('10.0.0.0/8', [2n, 2n, 1n]), ['10.0.0.0/10', '10.64.0.0/10', '10.128.0.0/9']);
  assert.deepEqual(cidrSubnets('2001:db8::/32', []), []);
  for (const prefix of ['bad', '1.2.3/24', '1.2.3.256/24', '10.0.0.0/33', ':::/64', '::/129', '::/1/2']) {
    assert.throws(() => parseTerraformCidr(prefix), undefined, prefix);
  }
  for (const prefix of [
    '/24', '10.0.0.0/not-a-prefix', '10.0.0.0/9007199254740992', '1.2.x.4/24',
    '1:2:3:4:5:6:7/128', '1:2:3:4:5:6:7:8:9/128',
    '::1:2:3:4:5:6:7:8/128', 'gg::/64', '::192.0.2.x/128',
  ]) assert.throws(() => parseTerraformCidr(prefix), undefined, prefix);
  assert.equal(parseTerraformCidr('2001:db8:0:0:0:0:0:1/128').family, 6);
  assert.throws(() => cidrHost('10.0.0.0/24', 256n));
  assert.throws(() => cidrHost('10.0.0.0/24', -257n));
  assert.throws(() => cidrNetmask('2001:db8::/32'));
  assert.throws(() => cidrSubnet('10.0.0.0/24', 9n, 0n));
  assert.throws(() => cidrSubnet('10.0.0.0/24', 2n, 4n));
  assert.throws(() => cidrSubnet('10.0.0.0/24', -25n, 1n));
  assert.throws(() => cidrSubnet('10.0.0.0/8', -1n, 1n << 32n), /subnet address exceeds the address width/);
  for (const bits of [[0n], [33n], [9n], [1n, 1n, 1n]]) assert.throws(() => cidrSubnets('10.0.0.0/24', bits));
  assert.throws(() => cidrSubnets('2001:db8::/126', [3n]));
  assert.throws(() => cidrSubnets('0.0.0.0/0', [1n]));
  assert.throws(() => cidrSubnets('::ffff:192.0.2.0/120', [1n]));
});

test('date and address edge cases match Terraform', { skip: !process.env.TERRAFORM_REFERENCE }, (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'terraform-date-cidr-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const expressions = [
    'timeadd("2024-01-01T00:00:00-00:00", "+0")',
    'formatdate("Z ZZZ ZZZZ ZZZZZ", "2024-01-01T00:00:00+00:00")',
    'timecmp("2024-01-01T0:00:00,1+24:60", "2024-01-01T00:00:00Z")',
    'cidrhost("::ffff:192.0.2.0/120", 1)', 'cidrnetmask("::ffff:192.0.2.0/120")',
    'cidrsubnet("10.0.0.0/8", -1, 0)', 'cidrsubnet("10.0.0.0/8", 2, -1)',
    'cidrsubnet("::ffff:192.0.2.0/120", 1, 1)',
    'can(cidrsubnets("0.0.0.0/0", 1))', 'can(cidrsubnets("::ffff:192.0.2.0/120", 1))',
  ];
  const input = 'jsonencode([' + expressions.join(',') + '])';
  const reference = spawnSync(process.env.TERRAFORM_REFERENCE, ['console', '-no-color'], {
    cwd: directory, input: input + '\n', encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, CHECKPOINT_DISABLE: '1' },
  });
  assert.ifError(reference.error);
  assert.equal(reference.status, 0, reference.stderr);
  const parsed = parseHclExpression(input);
  assert.deepEqual(parsed.diagnostics, []);
  assert.equal(evaluateExpression(parsed.expression).value, JSON.parse(reference.stdout.trim()));
});
