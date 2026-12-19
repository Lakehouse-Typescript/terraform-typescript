export async function runDependencyTasks<T>(options: {
  readonly tasks: readonly T[];
  readonly key: (task: T) => string;
  readonly dependencies: (task: T) => readonly string[];
  readonly parallelism: number;
  readonly execute: (task: T) => Promise<void>;
}): Promise<void> {
  if (!Number.isSafeInteger(options.parallelism) || options.parallelism < 1) throw new Error('Parallelism must be a positive integer.');
  const tasks = new Map(options.tasks.map((task) => [options.key(task), task]));
  if (tasks.size !== options.tasks.length) throw new Error('Duplicate dependency task address.');
  const dependencies = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const [key, task] of tasks) {
    const upstream = [...new Set(options.dependencies(task))].filter((dependency) => tasks.has(dependency));
    dependencies.set(key, upstream.length);
    if (!upstream.length) ready.push(key);
    for (const dependency of upstream) {
      const downstream = dependents.get(dependency) ?? [];
      downstream.push(key);
      dependents.set(dependency, downstream);
    }
  }
  type Result = { readonly key: string; readonly error?: unknown };
  const running = new Set<string>();
  const finished: Result[] = [];
  let wake: (() => void) | undefined;
  const complete = (result: Result): void => {
    finished.push(result);
    const notify = wake;
    wake = undefined;
    notify?.();
  };
  let failure: { readonly error: unknown } | undefined;
  let completed = 0;
  let next = 0;
  while (completed < tasks.size) {
    if (!failure) {
      while (next < ready.length && running.size < options.parallelism) {
        const key = ready[next++]!;
        running.add(key);
        void Promise.resolve().then(() => options.execute(tasks.get(key)!))
          .then(() => complete({ key }), (error: unknown) => complete({ key, error }));
      }
    }
    if (!running.size) {
      if (failure) throw failure.error;
      const blocked = [...dependencies].find(([, count]) => count > 0)?.[0];
      throw new Error(`Dependency cycle includes ${JSON.stringify(blocked)}.`);
    }
    if (!finished.length) await new Promise<void>((resolve) => { wake = resolve; });
    for (const result of finished.splice(0)) {
      running.delete(result.key);
      completed += 1;
      if ('error' in result && !failure) failure = { error: result.error };
      if (!failure) {
        for (const key of dependents.get(result.key) ?? []) {
          const count = dependencies.get(key)! - 1;
          dependencies.set(key, count);
          if (!count) ready.push(key);
        }
      }
    }
  }
  if (failure) throw failure.error;
}

export class WorkLimit {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Parallelism must be a positive integer.');
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active += 1;
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
