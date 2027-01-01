# Terraform TypeScript

Preview what a Terraform configuration will create or change. Parse HCL 2 files, validate resources and review the plan from TypeScript or the command line in Node.js. The compatibility target is Terraform CLI 1.17.3.

Node.js 22.19+ · [`terraform-typescript` on npm](https://www.npmjs.com/package/terraform-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/terraform-typescript/blob/main/FEATURES.md) · [State management and development](docs/usage.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Start in a new directory. The built-in `terraform_data` resource lets you try the full plan and apply cycle locally.

```sh
npm install terraform-typescript
```

Save this as `main.tf` beside `package.json`. The resource stores a message, and the output makes it available from the CLI.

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

The plan reads `Plan: 1 to add, 0 to change, 0 to destroy.`

To create the resource, run `npx terraform apply` and confirm the plan. Then read the saved message and check the plan again.

```sh
npx terraform output -raw message
npx terraform plan
```

The saved output is `Hello from Terraform`. Because the configuration now matches the local state, the second plan shows the resource is up to date.

## Command line

Use `npx terraform --help` for options and `npx terraform --version` to check the installed version.

Run `npx terraform fmt -check` to see which files need formatting. Use `validate` for the configuration and `plan` to review proposed changes before applying them.

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `terraform` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/terraform" --version
```

## Guides

The CLI also runs as `terraform-ts` and `terraform-typescript`. See [command-line options](docs/cli.md), [modules and providers](docs/providers.md), [state backends](docs/backend-sdks.md), [state locks](docs/usage.md#bound-a-local-state-lock-wait) and [compatibility](docs/compatibility.md).
