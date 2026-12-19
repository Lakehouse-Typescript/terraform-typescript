import { numberToString, type TerraformNumber } from './number.js';
import { isSensitiveMark, type TerraformType, type TerraformValue } from './value.js';

export function formatConsoleValue(value: TerraformValue, indent = 0): string {
  if (value.state === 'unknown') return '(known after apply)';
  if (isSensitiveMark(value)) return '(sensitive value)';
  if (value.ephemeral) return '(ephemeral value)';
  if (value.state === 'null') return formatNull(value.type);
  switch (value.type.kind) {
    case 'string': {
      const text = value.value as string;
      if (!text.includes('\n')) return JSON.stringify(text);
      const lines = text.split('\n');
      let delimiter = 'EOT';
      while (lines.some((line) => line.trim() === delimiter)) delimiter += '_';
      const padding = ' '.repeat(indent);
      return `<<${indent ? '-' : ''}${delimiter}\n${lines.map((line) => padding + line).join('\n')}\n${padding}${delimiter}`;
    }
    case 'number': return numberToString(value.value as TerraformNumber);
    case 'bool': return String(value.value);
    case 'object':
    case 'map': {
      const entries = [...(value.value as ReadonlyMap<string, TerraformValue>)].sort(([a], [b]) => compareKeys(a, b));
      const body = entries.map(([key, item]) => `${' '.repeat(indent + 2)}${JSON.stringify(key)} = ${formatConsoleValue(item, indent + 2)}`);
      const result = body.length ? `{\n${body.join('\n')}\n${' '.repeat(indent)}}` : '{}';
      return value.type.kind === 'map' ? `tomap(${result})` : result;
    }
    case 'tuple':
    case 'list':
    case 'set': {
      const items = value.value as readonly TerraformValue[];
      const body = items.map((item) => `${' '.repeat(indent + 2)}${formatConsoleValue(item, indent + 2)},`);
      const result = body.length ? `[\n${body.join('\n')}\n${' '.repeat(indent)}]` : '[]';
      return value.type.kind === 'tuple' ? result : `${value.type.kind === 'list' ? 'tolist' : 'toset'}(${result})`;
    }
    default: return 'null';
  }
}

export function formatConsoleType(type: TerraformType, indent = 0): string {
  const padding = '    '.repeat(indent);
  const childPadding = '    '.repeat(indent + 1);
  if (type.kind === 'object') {
    const entries = [...type.attributes].sort(([a], [b]) => compareKeys(a, b));
    if (!entries.length) return 'object({})';
    return `object({\n${entries.map(([key, child]) => `${childPadding}${key}: ${formatConsoleType(child, indent + 1)},`).join('\n')}\n${padding}})`;
  }
  if (type.kind === 'tuple') {
    if (!type.elements.length) return 'tuple([])';
    return `tuple([\n${type.elements.map((child) => `${childPadding}${formatConsoleType(child, indent + 1)},`).join('\n')}\n${padding}])`;
  }
  if (type.kind === 'list' || type.kind === 'map' || type.kind === 'set') {
    const complex = type.elementType.kind === 'object' || type.elementType.kind === 'tuple';
    const element = formatConsoleType(type.elementType, complex ? indent + 1 : indent);
    return complex ? `${type.kind}(\n${childPadding}${element},\n${padding})` : `${type.kind}(${element})`;
  }
  return type.kind === 'null' ? 'dynamic' : type.kind;
}

function formatNull(type: TerraformType): string {
  switch (type.kind) {
    case 'dynamic':
    case 'null': return 'null';
    case 'string': return 'tostring(null)';
    case 'number': return 'tonumber(null)';
    case 'bool': return 'tobool(null)';
    case 'list': return `tolist(null) /* of ${friendlyName(type.elementType)} */`;
    case 'set': return `toset(null) /* of ${friendlyName(type.elementType)} */`;
    case 'map': return `tomap(null) /* of ${friendlyName(type.elementType)} */`;
    default: return `null /* ${friendlyName(type)} */`;
  }
}

function friendlyName(type: TerraformType): string {
  if (type.kind === 'null' || type.kind === 'dynamic') return 'dynamic';
  if (type.kind === 'list' || type.kind === 'set' || type.kind === 'map') return `${type.kind} of ${friendlyName(type.elementType)}`;
  return type.kind;
}

function compareKeys(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
