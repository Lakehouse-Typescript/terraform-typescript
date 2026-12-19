import { decode as decodeMessagePack } from '@msgpack/msgpack';
import { numberValue, stringValue, type TerraformValue, type TerraformValuePath } from '../runtime/value.js';
import { planBytes, planMessages, planString, type PlanMessage } from './terraform-plan-archive.js';

export function planPathValues(path: PlanMessage): Array<string | number> {
  return planMessages(path, 1).map((step) => {
    if (planBytes(step, 1).length) return planString(step, 1);
    const key = planMessages(step, 2)[0];
    const bytes = key && planBytes(key, 1).at(-1);
    if (!bytes) throw new Error('The Terraform plan contains an invalid attribute path.');
    const value = decodeMessagePack(bytes, { useBigInt64: true });
    if (typeof value === 'string' || typeof value === 'number' && Number.isSafeInteger(value)) return value;
    if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
    throw new Error('The Terraform plan contains an unsupported attribute path key.');
  });
}

export function planValuePath(value: TerraformValue, keys: readonly (string | number)[]): TerraformValuePath {
  const path: Array<TerraformValuePath[number]> = [];
  let current = value;
  for (const key of keys) {
    if (current.type.kind === 'object' && typeof key === 'string') path.push({ kind: 'attribute', name: key });
    else if (typeof key === 'string') path.push({ kind: 'index', key: stringValue(key) });
    else path.push({ kind: 'index', key: numberValue(BigInt(key)) });
    if (current.state !== 'known') break;
    if (current.type.kind === 'object' || current.type.kind === 'map') {
      current = (current.value as ReadonlyMap<string, TerraformValue>).get(String(key)) ?? current;
    } else if (current.type.kind === 'list' || current.type.kind === 'tuple' || current.type.kind === 'set') {
      current = (current.value as readonly TerraformValue[])[Number(key)] ?? current;
    }
  }
  return path;
}
