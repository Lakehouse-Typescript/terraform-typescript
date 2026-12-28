# Terraform TypeScript — HCL parsing and infrastructure planning

Parse Terraform configuration, validate resources and preview infrastructure changes in Node.js. The implementation targets HCL 2 and Terraform CLI 1.17.3.

Node.js 22.19+ · [`terraform-typescript` on npm](https://www.npmjs.com/package/terraform-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/terraform-typescript/blob/main/FEATURES.md) · [State management and development](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Install the package in a new directory. The built-in `terraform_data` resource runs locally.

```sh
npm install terraform-typescript
```

Save this as `main.tf` alongside `package.json`.

```hcl
resource "terraform_data" "message" {
  input = "Hello from Terraform"
}

output "message" {
  value = terraform_data.message.output
}
```

Initialize the project, validate the configuration and review the plan.

```sh
npx terraform init
npx terraform validate
npx terraform plan
```

Look for `Plan: 1 to add, 0 to change, 0 to destroy.` The message becomes available when the resource is created.

To save it in local state, run `npx terraform apply` and confirm the plan. Run `npx terraform output -raw message` to print `Hello from Terraform`. A second plan shows the resource is up to date.

## Guides

The CLI also runs as `terraform-ts` and `terraform-typescript`. See [command-line options](docs/cli.md), [modules and providers](docs/providers.md), [state backends](docs/backend-sdks.md), [state locks](docs/usage.md#bound-a-local-state-lock-wait) and [compatibility](docs/compatibility.md).
