# terraform-typescript

Node.js 22.19+ · [npm][lh-pkg] · [Ecosystem][lh-hub]

A TypeScript implementation of Terraform's configuration language and core,
targeting Terraform CLI 1.17.3 and HCL 2.

[Quick start](#quick-start) · [Guides](#guides) · [Development](#development) · [License](#license)

## Quick start

Use Node.js 22.19 or later in a new project directory.

```sh
npm install terraform-typescript
```

Save this as `main.tf`.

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
npx terraform-ts init
npx terraform-ts validate
npx terraform-ts plan
```

The plan shows one `terraform_data.message` resource to create. The built-in
resource keeps this example local. Use `npx terraform-ts apply` to save the
result to the local state file.

## Guides

[Guide index](docs/index.md)

- [Command line](docs/cli.md)
- [Modules and providers](docs/providers.md)
- [Compatibility foundation](docs/compatibility.md)

Cloud state backends load their SDKs when used. See [State backend SDKs](docs/backend-sdks.md)
for the packages to install for each backend.

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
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
