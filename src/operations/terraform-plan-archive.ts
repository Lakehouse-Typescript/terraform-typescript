import * as yauzl from 'yauzl';
import { TERRAFORM_CORE_VERSION } from '../version.js';

type WireValue = bigint | Buffer;
export type PlanMessage = ReadonlyMap<number, readonly WireValue[]>;
export const MAX_TERRAFORM_PLAN_BYTES = 512 * 1024 * 1024;

export interface TerraformPlanArchive {
  readonly message: PlanMessage;
  readonly state: string;
  readonly files: ReadonlyMap<string, Buffer>;
}

export function isTerraformPlanArchive(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
}

export async function readTerraformPlanArchive(bytes: Buffer): Promise<TerraformPlanArchive> {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  const files = new Map<string, Buffer>();
  let total = 0;
  try {
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (name !== 'tfplan' && name !== 'tfstate' && name !== 'tfstate-prev' && name !== 'terraform-ts/plan.json'
        && name !== '.terraform.lock.hcl' && !name.startsWith('tfconfig/')) continue;
      if (name.split('/').some((part) => part === '..' || part === '.') || files.has(name)) {
        throw new Error('The Terraform plan contains an invalid or duplicate entry.');
      }
      total += entry.uncompressedSize;
      if (total > MAX_TERRAFORM_PLAN_BYTES || entry.isEncrypted()) {
        throw new Error('The Terraform plan archive is too large or encrypted.');
      }
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
      files.set(name, Buffer.concat(chunks));
    }
  } finally {
    zip.close();
  }
  const plan = files.get('tfplan');
  const state = files.get('tfstate');
  if (!plan || !state || !files.has('tfstate-prev') || !files.has('tfconfig/modules.json')) {
    throw new Error('The archive is not a complete Terraform plan.');
  }
  const message = readPlanMessage(plan);
  if (planInteger(message, 1) !== 3) throw new Error('The Terraform plan format version is unsupported.');
  const version = planString(message, 14);
  if (version !== TERRAFORM_CORE_VERSION) {
    throw new Error('The Terraform plan was created by version ' + version + '. This reader supports ' + TERRAFORM_CORE_VERSION + '.');
  }
  return { message, state: state.toString('utf8'), files };
}

// The saved-plan container uses protobuf wire fields. Unknown fields are skipped
// so that each reader only needs to interpret the messages it consumes.
export function readPlanMessage(bytes: Buffer): PlanMessage {
  const fields = new Map<number, WireValue[]>();
  let offset = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (offset >= bytes.length) break;
      const byte = bytes[offset++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error('The Terraform plan contains an invalid protobuf value.');
  };
  while (offset < bytes.length) {
    const tag = varint();
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field < 1 || field > 0x1fffffff) throw new Error('The Terraform plan contains an invalid field.');
    let value: WireValue;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const length = Number(varint());
      if (!Number.isSafeInteger(length) || length < 0 || length > bytes.length - offset) {
        throw new Error('The Terraform plan contains an invalid field length.');
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else if (wire === 1 || wire === 5) {
      const length = wire === 1 ? 8 : 4;
      if (length > bytes.length - offset) throw new Error('The Terraform plan contains a truncated field.');
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else throw new Error('The Terraform plan contains an unsupported wire type.');
    const values = fields.get(field) ?? [];
    values.push(value);
    fields.set(field, values);
  }
  return fields;
}

export function planBytes(message: PlanMessage, field: number): Buffer[] {
  return (message.get(field) ?? []).filter((value): value is Buffer => Buffer.isBuffer(value));
}

export function planString(message: PlanMessage, field: number): string {
  return planBytes(message, field).at(-1)?.toString('utf8') ?? '';
}

export function planInteger(message: PlanMessage, field: number): number {
  const values = message.get(field) ?? [];
  const value = values.at(-1);
  return typeof value === 'bigint' ? Number(value) : 0;
}

export function planMessages(message: PlanMessage, field: number): PlanMessage[] {
  return planBytes(message, field).map(readPlanMessage);
}
