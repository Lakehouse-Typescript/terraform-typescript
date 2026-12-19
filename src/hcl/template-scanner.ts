export function parseTemplateFor(source: string): { readonly keyVariable?: string; readonly valueVariable: string; readonly collection: string } | undefined {
  const match = /^(?:([\p{ID_Start}_][\p{ID_Continue}-]*)\s*,\s*)?([\p{ID_Start}_][\p{ID_Continue}-]*)\s+in\s+([\s\S]+)$/u.exec(source);
  if (!match?.[2] || !match[3]) return undefined;
  return { ...(match[1] ? { keyVariable: match[1] } : {}), valueVariable: match[2], collection: match[3] };
}

export function findTemplateSequenceEnd(source: string, start: number): number {
  return sequenceEnd(source, start, 0);
}

function sequenceEnd(source: string, start: number, nesting: number): number {
  if (nesting > 256) return -1;
  if (source[start - 2] === '%' && (source.startsWith('#', start) || source.startsWith('~#', start))) {
    const plain = source.indexOf('#}', start);
    const trimmed = source.indexOf('#~}', start);
    if (plain < 0) return trimmed < 0 ? -1 : trimmed + 2;
    return trimmed >= 0 && trimmed < plain ? trimmed + 2 : plain + 1;
  }
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"') {
      index = quotedEnd(source, index, nesting + 1);
      if (index < 0) return -1;
    } else if (character === '#' || source.startsWith('//', index)) {
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1;
    } else if (source.startsWith('/*', index)) {
      index = source.indexOf('*/', index + 2);
      if (index < 0) return -1;
      index += 1;
    } else if (source.startsWith('<<', index)) {
      const heredoc = /^<<(-?)([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/u.exec(source.slice(index));
      if (heredoc?.[2]) {
        const indented = heredoc[1] === '-';
        let lineStart = index + heredoc[0].length;
        let found = false;
        while (lineStart < source.length) {
          const newline = source.indexOf('\n', lineStart);
          const lineEnd = newline < 0 ? source.length : newline;
          const line = source.slice(lineStart, lineEnd).replace(/\r$/u, '');
          if ((indented ? line.trimStart() : line) === heredoc[2]) {
            index = lineEnd - 1;
            found = true;
            break;
          }
          lineStart = lineEnd + 1;
        }
        if (!found) return -1;
      }
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1;
}

function quotedEnd(source: string, start: number, nesting: number): number {
  if (nesting > 256) return -1;
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
    } else if (source.startsWith('$${', index) || source.startsWith('%%{', index)) {
      index += 2;
    } else if (source.startsWith('${', index) || source.startsWith('%{', index)) {
      index = sequenceEnd(source, index + 2, nesting);
      if (index < 0) return -1;
    } else if (source[index] === '"') {
      return index;
    } else if (source[index] === '\n' || source[index] === '\r') {
      return -1;
    }
  }
  return -1;
}
