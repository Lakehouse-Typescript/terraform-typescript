export interface TerraformCidrNetwork {
  readonly address: bigint;
  readonly width: 32 | 128;
  readonly prefixLength: number;
  readonly family: 4 | 6;
}

export function cidrHost(prefix: string, hostNumber: bigint): string {
  const network = parseTerraformCidr(prefix);
  const hostBits = network.width - network.prefixLength;
  const hostMaximum = (1n << BigInt(hostBits)) - 1n;
  const offset = hostNumber < 0n ? (1n << BigInt(hostBits)) + hostNumber : hostNumber;
  if (offset < 0n || offset > hostMaximum) {
    throw new Error(`prefix of /${network.prefixLength} does not accommodate a host numbered ${hostNumber}`);
  }
  const shift = isMappedIpv4(network.address, network.family) ? 96n : 0n;
  return formatTerraformIp(network.address | (offset << shift), network.family);
}

export function cidrNetmask(prefix: string): string {
  const network = parseTerraformCidr(prefix);
  if (network.family !== 4 && !isMappedIpv4(network.address, network.family)) {
    throw new Error(`IPv6 addresses cannot have a netmask: ${prefix}`);
  }
  return formatTerraformIp(maskFor(network.width, network.prefixLength), network.family);
}

export function cidrSubnet(prefix: string, newBits: bigint, networkNumber: bigint): string {
  const network = parseTerraformCidr(prefix);
  const remainingBits = network.width - network.prefixLength;
  if (newBits > BigInt(remainingBits) || newBits < -(1n << 63n)) {
    throw new Error(`insufficient address space to extend prefix of ${network.prefixLength} by ${newBits}`);
  }
  const maxNetworkNumber = newBits < 0n || newBits >= 64n ? (1n << 64n) - 1n : (1n << newBits) - 1n;
  const magnitude = networkNumber < 0n ? -networkNumber : networkNumber;
  if ((magnitude & ((1n << 64n) - 1n)) > maxNetworkNumber) {
    throw new Error(`prefix extension of ${newBits} does not accommodate a subnet numbered ${networkNumber}`);
  }
  const prefixLength = BigInt(network.prefixLength) + newBits;
  if (prefixLength < 0n) {
    if (networkNumber === 0n) return '<nil>';
    throw new Error('subnet address exceeds the address width');
  }
  const inserted = network.address | (networkNumber << (BigInt(network.width) - prefixLength));
  const address = inserted < 0n ? -inserted : inserted;
  if (address >= 1n << BigInt(network.width)) throw new Error('subnet address exceeds the address width');
  return formatTerraformNetwork(address, network.family, Number(prefixLength));
}

export function cidrSubnets(prefix: string, newBits: readonly bigint[]): readonly string[] {
  const network = parseTerraformCidr(prefix);
  const output: string[] = [];
  const parentSize = 1n << BigInt(network.width - network.prefixLength);
  let nextOffset = 0n;

  for (const [index, extension] of newBits.entries()) {
    const argumentNumber = index + 2;
    if (extension < 1n) throw new Error(`argument ${argumentNumber} must extend prefix by at least one bit`);
    if (extension > 32n) throw new Error(`argument ${argumentNumber} may not extend prefix by more than 32 bits`);
    const prefixLength = network.prefixLength + Number(extension);
    if (prefixLength > network.width) {
      const protocol = network.width === 32 ? 'IPv4' : 'IPv6';
      throw new Error(`argument ${argumentNumber} would extend prefix to ${prefixLength} bits, which is too long for an ${protocol} address`);
    }

    const subnetSize = 1n << BigInt(network.width - prefixLength);
    const alignedOffset = ((nextOffset + subnetSize - 1n) / subnetSize) * subnetSize;
    const address = network.address + alignedOffset;
    if (network.address === 0n || isMappedIpv4(address, network.family) || alignedOffset + subnetSize > parentSize) {
      const previous = output[output.length - 1] ?? `${formatTerraformIp(network.address, network.family)}/${network.prefixLength}`;
      throw new Error(`argument ${argumentNumber} has not enough remaining address space for a subnet with a prefix of ${prefixLength} bits after ${previous}`);
    }
    output.push(formatTerraformNetwork(address, network.family, prefixLength));
    nextOffset = alignedOffset + subnetSize;
  }
  return output;
}

function isMappedIpv4(address: bigint, family: 4 | 6): boolean {
  return family === 6 && address >> 32n === 0xffffn;
}

function formatTerraformNetwork(address: bigint, family: 4 | 6, prefixLength: number): string {
  const displayedPrefix = isMappedIpv4(address, family) ? Math.max(0, prefixLength - 96) : prefixLength;
  return `${formatTerraformIp(address, family)}/${displayedPrefix}`;
}

export function parseTerraformCidr(value: string): TerraformCidrNetwork {
  const slash = value.indexOf('/');
  if (slash < 1 || slash !== value.lastIndexOf('/')) throw invalidCidr(value);
  const addressText = value.slice(0, slash);
  const rawPrefixLength = value.slice(slash + 1);
  if (!/^\d+$/u.test(rawPrefixLength)) throw invalidCidr(value);

  const hasIpv6Syntax = addressText.includes(':');
  const family: 4 | 6 = hasIpv6Syntax ? 6 : 4;
  const width: 32 | 128 = hasIpv6Syntax ? 128 : 32;
  const prefixLength = Number(rawPrefixLength);
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0 || prefixLength > width) throw invalidCidr(value);
  const address = hasIpv6Syntax ? parseIpv6(addressText) : parseIpv4(addressText);
  if (address === undefined) throw invalidCidr(value);
  return {
    address: address & maskFor(width, prefixLength),
    width,
    prefixLength,
    family,
  };
}

function parseIpv4(value: string): bigint | undefined {
  const octets = value.split('.');
  if (octets.length !== 4) return undefined;
  let address = 0n;
  for (const octet of octets) {
    if (!/^\d+$/u.test(octet)) return undefined;
    const number = BigInt(octet);
    if (number > 255n) return undefined;
    address = (address << 8n) | number;
  }
  return address;
}

function parseIpv6(value: string): bigint | undefined {
  let addressText = value;
  if (addressText.includes('.')) {
    const colon = addressText.lastIndexOf(':');
    if (colon < 0) return undefined;
    const ipv4 = parseIpv4(addressText.slice(colon + 1));
    if (ipv4 === undefined) return undefined;
    const firstGroup = ((ipv4 >> 16n) & 0xffffn).toString(16);
    const secondGroup = (ipv4 & 0xffffn).toString(16);
    addressText = `${addressText.slice(0, colon + 1)}${firstGroup}:${secondGroup}`;
  }

  const compression = addressText.indexOf('::');
  if (compression !== addressText.lastIndexOf('::')) return undefined;
  const compressed = compression >= 0;
  const leftText = compressed ? addressText.slice(0, compression) : addressText;
  const rightText = compressed ? addressText.slice(compression + 2) : '';
  const left = leftText === '' ? [] : leftText.split(':');
  const right = rightText === '' ? [] : rightText.split(':');
  if ([...left, ...right].some((group) => !/^[0-9a-fA-F]{1,4}$/u.test(group))) return undefined;
  const groups = [...left, ...right];
  if (compressed ? groups.length >= 8 : groups.length !== 8) return undefined;
  const zeroGroups = compressed ? 8 - groups.length : 0;
  const expanded = [...left, ...Array.from({ length: zeroGroups }, () => '0'), ...right];
  if (expanded.length !== 8) return undefined;
  return expanded.reduce((result, group) => (result << 16n) | BigInt(`0x${group}`), 0n);
}

function formatTerraformIp(address: bigint, family: 4 | 6): string {
  if (family === 4 || isMappedIpv4(address, family)) {
    const ipv4 = address & 0xffffffffn;
    return [24n, 16n, 8n, 0n].map((shift) => Number((ipv4 >> shift) & 0xffn)).join('.');
  }

  const groups = Array.from({ length: 8 }, (_, index) => Number((address >> BigInt((7 - index) * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLength = 1;
  for (let index = 0; index < groups.length;) {
    if (groups[index] !== 0) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < groups.length && groups[end] === 0) end += 1;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }
  if (bestStart < 0) return groups.map((group) => group.toString(16)).join(':');
  const before = groups.slice(0, bestStart).map((group) => group.toString(16)).join(':');
  const after = groups.slice(bestStart + bestLength).map((group) => group.toString(16)).join(':');
  return `${before}::${after}`;
}

function maskFor(width: number, prefixLength: number): bigint {
  if (prefixLength === 0) return 0n;
  return ((1n << BigInt(prefixLength)) - 1n) << BigInt(width - prefixLength);
}

function invalidCidr(value: string): Error {
  return new Error(`invalid CIDR expression: ${JSON.stringify(value)}`);
}
