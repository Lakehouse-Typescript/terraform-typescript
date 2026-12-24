import type { ProtocolDynamicValue } from '../providers/dynamic-value.js';

export function dynamicMessage(value: unknown, message: string): ProtocolDynamicValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(message);
  const dynamic = value as Record<string, unknown>;
  const msgpack = bytes(dynamic.msgpack);
  const json = bytes(dynamic.json);
  if (msgpack.length > 0) return { msgpack };
  if (json.length > 0) return { json };
  throw new Error(message);
}

export function hasDeferredResult(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0;
}

export function bytes(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
}
