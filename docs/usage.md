# Terraform TypeScript — State management and development

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

## Bound a local state lock wait

Keep the lock around the full read, change and write sequence. Start
with a fresh signal for each attempt. In the example, cancellation at
two seconds takes precedence over the five-second lock timeout if another
writer still holds the lock.

```js
import { acquireLocalStateLock } from "terraform-typescript";

const release = await acquireLocalStateLock("terraform.tfstate", {
  timeoutMs: 5000, operation: "refresh", signal: AbortSignal.timeout(2000),
});
try {
  // This caller owns the lock while it updates the state.
} finally {
  await release();
}
```

A zero timeout tries once. On contention the timeout reports the lock path,
while cancellation rejects with the signal reason. Only the successful
caller receives the release function. After acquisition, that caller keeps
ownership until release, even if its waiting signal expires.

## Release a state lock

Both `acquireLocalStateLock` and `acquireAzureStateLock` return callable
release handles. In TypeScript, `await using lock = await acquireLocalStateLock(path)`
releases the lock on scope exit. Calling `await lock()` early shares that
release operation with the scope cleanup.

## Check error types

Import `isEvaluationError` from `terraform-typescript` or
`terraform-typescript/errors`. `isEvaluationError(error)` narrows a caught
value to `EvaluationError`. Use `error.range` to report the expression
location when available.

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

### Check operation parallelism

On Linux or macOS, the local provider fixture records the peak number of
active operations at parallelism 1 and 2. It checks parent-first creation,
child-first destruction and saved state after a partial apply.

```sh
npm run build
node --test tests/parallelism.test.mjs
```

## Specification sources

- [HCL syntax-agnostic information model](https://github.com/hashicorp/hcl/blob/main/spec.md)
- [HCL native syntax specification](https://github.com/hashicorp/hcl/blob/main/hclsyntax/spec.md)
- [HCL JSON syntax specification](https://github.com/hashicorp/hcl/blob/main/json/spec.md)
- [Terraform CLI 1.17.3 release](https://github.com/hashicorp/terraform/releases/tag/v1.17.3)
- [Terraform provider protocol](https://developer.hashicorp.com/terraform/plugin/terraform-plugin-protocol)
