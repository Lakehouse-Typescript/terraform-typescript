export interface SourcePosition {
  readonly offset: number;
  readonly line: number;
  readonly column: number;
}

export interface SourceRange {
  readonly filename: string;
  readonly start: SourcePosition;
  readonly end: SourcePosition;
}

export interface SourceLocated {
  readonly range: SourceRange;
}

export function rangeFrom(
  filename: string,
  start: SourcePosition,
  end: SourcePosition,
): SourceRange {
  return { filename, start, end };
}
