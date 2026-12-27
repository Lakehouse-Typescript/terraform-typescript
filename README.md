# Terraform TypeScript — Infrastructure planning and HCL

Parse Terraform configurations, validate resources, and plan infrastructure changes in TypeScript. The configuration language and core target HCL 2 and Terraform CLI 1.17.3.

Node.js 22.19+ · [`terraform-typescript` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [State locks](#bound-a-local-state-lock-wait) · [Features](https://github.com/Lakehouse-Typescript/terraform-typescript/blob/main/FEATURES.md) · [Guides](#guides) · [Development](#development) · [License](#license)

## Quick start

The installed command is `terraform`. Its aliases are `terraform-ts` and `terraform-typescript`.

Use Node.js 22.19 or later in a new project directory. This example uses the built-in `terraform_data` resource, so you can plan and apply the change entirely on your machine.

```sh
npm install terraform-typescript
```

Save the configuration below as `main.tf` next to your `package.json`.

```hcl
resource "terraform_data" "message" {
  input = "Hello from Terraform"
}

output "message" {
  value = terraform_data.message.output
}
```

Initialize the project, validate the configuration, and review the plan.

```sh
npx terraform init
npx terraform validate
npx terraform plan
```

Look for `Plan: 1 to add, 0 to change, 0 to destroy.` The output appears as
`(known after apply)` because `terraform_data.message` supplies the value
when it is created.

To save the result in local state, run `npx terraform apply` and confirm the
plan. Then run `npx terraform output -raw message` to print
`Hello from Terraform`. Run `npx terraform plan` again. With the same
configuration and saved state, the second plan leaves the resource unchanged.

## Guides

[Guide index](docs/index.md)

- [Command line](docs/cli.md)
- [Modules and providers](docs/providers.md)
- [Compatibility foundation](docs/compatibility.md)

Cloud state backends load their SDKs when used. See [State backend SDKs](docs/backend-sdks.md)
for the packages to install for each backend.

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

## Narrow caught errors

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

## License

Apache License 2.0. See [LICENSE](LICENSE).

[lh-pkg]: https://www.npmjs.com/package/terraform-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
