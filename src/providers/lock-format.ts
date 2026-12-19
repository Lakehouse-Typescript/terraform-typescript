interface LockSelection {
  readonly version: string;
  readonly constraints?: string;
  readonly hashes: readonly string[];
}

interface Constraint {
  readonly major: bigint;
  readonly minor: bigint;
  readonly patch: bigint;
  readonly prerelease: string;
  readonly metadata: string;
  readonly priority: number;
  readonly text: string;
}

export function renderProviderLockFile(selections: ReadonlyMap<string, LockSelection>): string {
  const lines = [
    '# This file is maintained automatically by "terraform init".',
    '# Manual edits may be lost in future updates.',
    '',
  ];
  for (const [source, selection] of [...selections].sort(([left], [right]) => compareText(left, right))) {
    lines.push('provider ' + JSON.stringify(source) + ' {');
    lines.push('  version = ' + JSON.stringify(selection.version));
    const constraints = selection.constraints ? normalizeProviderLockConstraints(selection.constraints) : '';
    if (constraints) lines.push('  constraints = ' + JSON.stringify(constraints));
    if (selection.hashes.length) {
      lines.push('  hashes = [');
      for (const hash of [...new Set(selection.hashes)].sort(compareText)) lines.push('    ' + JSON.stringify(hash) + ',');
      lines.push('  ]');
    }
    lines.push('}', '');
  }
  return lines.join('\n') + '\n';
}

export function normalizeProviderLockConstraints(value: string): string {
  if (!value.trim()) return '';
  const constraints = new Map<string, Constraint>();
  for (const part of value.split(',')) {
    const match = /^\s*(?:(~>|>=|<=|!=|=|>|<)\s*)?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?\s*$/.exec(part);
    if (!match) throw new Error('Invalid provider version constraint ' + JSON.stringify(value) + '.');
    const operator = match[1] ?? '=';
    const major = BigInt(match[2]!);
    const minor = BigInt(match[3] ?? 0);
    const patch = BigInt(match[4] ?? 0);
    const prerelease = match[5] ?? '';
    const metadata = match[6] ?? '';
    const minorOnly = operator === '~>' && match[4] === undefined;
    const priority = operator === '>' ? 1 : operator === '>=' ? 2 : operator === '=' ? 3
      : operator === '~>' ? minorOnly ? 5 : 4 : operator === '<=' ? 6 : operator === '<' ? 7 : 8;
    const version = String(major) + '.' + String(minor) + (minorOnly ? '' : '.' + String(patch))
      + (prerelease ? '-' + prerelease : '') + (metadata ? '+' + metadata : '');
    const text = (operator === '=' ? '' : operator + ' ') + version;
    constraints.set(text, { major, minor, patch, prerelease, metadata, priority, text });
  }
  return [...constraints.values()].sort((left, right) => {
    for (const component of ['major', 'minor', 'patch'] as const) {
      if (left[component] !== right[component]) return left[component] < right[component] ? -1 : 1;
    }
    return comparePrerelease(left.prerelease, right.prerelease)
      || compareText(left.metadata, right.metadata) || left.priority - right.priority;
  }).map((constraint) => constraint.text).join(', ');
}

function comparePrerelease(left: string, right: string): number {
  if (!left || !right) return left === right ? 0 : left ? -1 : 1;
  const a = left.split('.');
  const b = right.split('.');
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const first = a[index];
    const second = b[index];
    if (first === undefined || second === undefined) return first === second ? 0 : first === undefined ? -1 : 1;
    const numericFirst = /^\d+$/.test(first);
    const numericSecond = /^\d+$/.test(second);
    if (numericFirst && numericSecond) {
      if (BigInt(first) !== BigInt(second)) return BigInt(first) < BigInt(second) ? -1 : 1;
    } else if (numericFirst !== numericSecond) return numericFirst ? -1 : 1;
    else {
      const compared = compareText(first, second);
      if (compared) return compared;
    }
  }
  return 0;
}

function compareText(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
