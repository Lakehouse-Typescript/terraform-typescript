type Change = { readonly kind: ' ' | '-' | '+'; readonly line: string };

export function unifiedDiff(filename: string, before: string, after: string): string {
  if (before === after) return '';
  const changes = lineChanges(splitLines(before), splitLines(after));
  const hunks: Array<{ start: number; end: number }> = [];
  const oldPositions = [0];
  const newPositions = [0];
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]!;
    oldPositions.push(oldPositions[index]! + (change.kind === '+' ? 0 : 1));
    newPositions.push(newPositions[index]! + (change.kind === '-' ? 0 : 1));
    if (change.kind === ' ') continue;
    const start = Math.max(0, index - 3);
    const end = Math.min(changes.length, index + 4);
    const previous = hunks.at(-1);
    if (previous && start <= previous.end) previous.end = end;
    else hunks.push({ start, end });
  }

  let result = '--- old/' + filename + '\n+++ new/' + filename + '\n';
  for (const hunk of hunks) {
    const oldStart = oldPositions[hunk.start]!;
    const newStart = newPositions[hunk.start]!;
    result += '@@ -' + range(oldStart, oldPositions[hunk.end]! - oldStart)
      + ' +' + range(newStart, newPositions[hunk.end]! - newStart) + ' @@\n';
    for (const change of changes.slice(hunk.start, hunk.end)) {
      result += change.kind + change.line;
      if (!change.line.endsWith('\n')) result += '\n\\ No newline at end of file\n';
    }
  }
  return result;
}

function range(preceding: number, count: number): string {
  if (count === 0) return preceding + ',0';
  return count === 1 ? String(preceding + 1) : (preceding + 1) + ',' + count;
}

function splitLines(source: string): string[] {
  return source.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function lineChanges(before: readonly string[], after: readonly string[]): Change[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix += 1;

  const oldCount = before.length - prefix - suffix;
  const newCount = after.length - prefix - suffix;
  const result: Change[] = before.slice(0, prefix).map((line) => ({ kind: ' ', line }));
  const cells = (oldCount + 1) * (newCount + 1);
  if (cells > 2_000_000) {
    for (const line of before.slice(prefix, prefix + oldCount)) result.push({ kind: '-', line });
    for (const line of after.slice(prefix, prefix + newCount)) result.push({ kind: '+', line });
  } else {
    const width = newCount + 1;
    const lengths = new Uint32Array(cells);
    for (let old = oldCount - 1; old >= 0; old -= 1) {
      for (let next = newCount - 1; next >= 0; next -= 1) {
        const position = old * width + next;
        lengths[position] = before[prefix + old] === after[prefix + next]
          ? 1 + lengths[position + width + 1]!
          : Math.max(lengths[position + width]!, lengths[position + 1]!);
      }
    }
    let old = 0;
    let next = 0;
    while (old < oldCount || next < newCount) {
      if (old < oldCount && next < newCount && before[prefix + old] === after[prefix + next]) {
        result.push({ kind: ' ', line: before[prefix + old++]! });
        next += 1;
      } else if (old < oldCount && (next === newCount
        || lengths[(old + 1) * width + next]! >= lengths[old * width + next + 1]!)) {
        result.push({ kind: '-', line: before[prefix + old++]! });
      } else result.push({ kind: '+', line: after[prefix + next++]! });
    }
  }
  for (const line of before.slice(before.length - suffix)) result.push({ kind: ' ', line });
  return result;
}
