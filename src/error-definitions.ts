export class QueryError extends Error {
  constructor(
    summary: string,
    readonly detail: string,
  ) {
    super(summary);
  }
}

export class TypeConstraintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TypeConstraintError';
  }
}
