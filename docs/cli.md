# Command line

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

On this page

- [Build and verify](#build-and-verify)
- [Inspect and validate](#inspect-and-validate)
- [Providers](#providers)
- [Stacks](#stacks)
- [Planning and state](#planning-and-state)
- [HCL parser](#hcl-parser)

## Build and verify

To build and test a local checkout, use Node.js 22.19 or later.

```sh
npm ci
npm run build
npm test
npm run test:coverage
npm run test:coverage -- --check
```

## Inspect and validate

```sh
node dist/cli.js version
node dist/cli.js version -json
node dist/cli.js validate
node dist/cli.js test
node dist/cli.js query -json
node dist/cli.js fmt -check -recursive
node dist/cli.js console
node dist/cli.js graph
node dist/cli.js metadata functions -json
```

## Providers

```sh
node dist/cli.js providers schema -json
node dist/cli.js providers mirror ./provider-mirror
node dist/cli.js providers lock -platform=linux_amd64
```

The coverage command writes an HTML report to `coverage/` and a JSON summary to
`coverage/coverage-summary.json`. Use `--check` to require 99% coverage for lines,
statements, functions, and branches. Pass test file paths after `--` to measure a
focused set of tests.

`metadata functions -json` reports function descriptions, parameter types, nullability,
and return types for editor integrations.

`version -json` reports the Terraform compatibility target, platform, and locked
provider selections. The command reads the local lock file and works offline.

The `fmt` command formats `.tf`, `.tfvars`, test, mock, and query HCL files. It supports
recursive discovery, standard input, check mode, and unified diffs. It preserves inline
layouts and normalizes block labels, legacy variable types, and interpolation-only
arguments.

## Stacks

```sh
node dist/cli.js stacks fmt -check -recursive
node dist/cli.js stacks init
node dist/cli.js stacks validate -json
node dist/cli.js stacks list -organization-name=example -json
```

Use `stacks init` to download module and Stack sources and lock provider versions and
checksums. It supports local sources, Git repositories, HTTPS archives, and registry
sources. Use `-upgrade` to select newer compatible provider versions.

The `stacks validate` command checks component inputs, dependencies, provider
configurations, and output types. Place a `.terraform-version` file alongside the root
component and deployment files, then run `stacks init` before validation. Use `-json`
for machine-readable diagnostics.

The `stacks fmt` command formats `.tfcomponent.hcl` and `.tfdeploy.hcl` files. It
supports recursive discovery, standard input, check mode, and unified diffs. Use
`stacks providers-lock` to record provider versions and checksums from component
configurations. Repeat `-platform=OS_ARCH` to select target platforms, or use `-json`
for machine-readable output.

The Stack commands also manage HCP Terraform configurations and deployments. Set
`TF_STACKS_ORGANIZATION_NAME`, `TF_STACKS_PROJECT_NAME`, and `TF_STACKS_STACK_NAME` to
select a Stack by name. Use `TF_STACKS_HOSTNAME` to select a host and configure
credentials through Terraform's credential settings or `TF_STACKS_TOKEN`.

```sh
node dist/cli.js stacks create -with-template
node dist/cli.js stacks configuration upload -speculative -json
node dist/cli.js stacks configuration show -json
node dist/cli.js stacks deployment-group list -configuration-id=stc-example -json
node dist/cli.js stacks deployment-run show -deployment-run-id=sdr-example -json
```

Use `configuration fetch` to fetch a VCS configuration, and the `deployment-group` and
`deployment-run` commands to approve plans, rerun deployments, or follow their progress.
`deployment-step artifacts` retrieves plan, apply, or debug artifacts. Each command
provides `-help` for its options.

## Planning and state

Run these commands individually from the intended configuration and workspace. Apply and
state commands update the selected infrastructure or state.

```sh
node dist/cli.js init
node dist/cli.js import aws_instance.example i-abcd1234
node dist/cli.js state list
node dist/cli.js state rm -dry-run terraform_data.example
node dist/cli.js state mv 'aws_instance.old[0]' 'aws_instance.new[0]'
node dist/cli.js plan
node dist/cli.js apply
node dist/cli.js output
```

`workspace new -state=PATH NAME` checks the source file before creating or selecting
the workspace. A missing or invalid file leaves the workspace name available for a retry.

`workspace delete NAME` requires exactly one name. For local workspaces it acquires
the state lock and checks the directory before deleting the state and its standard
`.backup` file. Move other files out of the directory first. Use `-force` to allow
deleting a workspace with resources or outputs. Even with `-force`, the command
respects the lock and refuses to delete unrelated files.

Use `-target` with `plan`, `apply`, `destroy`, or `refresh` to select resource and
module addresses. Repeat the option to select several addresses. Indexed addresses
select individual instances, and planning includes the dependencies needed for the
selected work.

```sh
node dist/cli.js plan -target=terraform_data.example
node dist/cli.js plan '-target=module.app["production"].terraform_data.example'
```

Destroy targeting includes dependent resources, including dependencies recorded in
state. Targeted plans show a warning and are useful for focused recovery. Run a full
plan afterward to review the complete configuration.

Use `-parallelism=N` with `plan`, `apply`, `destroy`, `refresh`, or `test` to limit
concurrent operations. The default is 10. Dependencies are respected at every setting,
and state updates are saved in sequence.

```sh
node dist/cli.js plan -parallelism=4 -out=plan
node dist/cli.js apply -parallelism=4 plan
```

For local state, `-state=PATH` selects the input file, `-state-out=PATH` selects the
output file, and `-backup=PATH` selects the backup of the previous output. Use
`-backup=-` to disable the backup. When the paths differ, writers lock both input
and output in a consistent order and share one `-lock-timeout` across those locks.
The backup path must differ from both state files and their lock files, even with
`-lock=false`. Saved plans use the state selected when they are applied. Remote
backends use their configured storage.

```sh
node dist/cli.js plan -state=source.tfstate -out=plan
node dist/cli.js apply -state=source.tfstate -state-out=next.tfstate plan
```

Use `plan -generate-config-out=generated.tf` to generate resource configuration for root
import blocks awaiting resource configuration. The destination must be a new
file. Review the generated HCL before applying, and provide values for sensitive or
write-only attributes as needed. Imports into modules or indexed resource instances use
their existing resource configuration.

```sh
node dist/cli.js plan -generate-config-out=generated.tf -out=plan
node dist/cli.js show -json plan
```

`show` also reads Terraform 1.17.3 saved-plan archives, including resource changes,
drift, outputs, checks, and provider actions. Use `show -json` for the structured
representation. Provider-backed plans use the corresponding installed provider schemas.
The TypeScript CLI creates Terraform-compatible archives for supported local and
configured backend plans, including managed provider resources, modules, data reads,
check-scoped provider data, assertions, lifecycle and output conditions, variable
validations, targeted operations, provider actions, and resource and removed-block
provisioners, ephemeral input variables, and provider ephemeral resources. Both CLIs can
show and apply these archives. Regular and refresh-only archives preserve recorded
resource drift, deletions, and data snapshots. Targeted archives preserve unrelated
state and outputs, including values from unselected module instances. Saved plans
preserve known and deferred `terraform_remote_state` reads, including check-scoped
reads. The TypeScript JSON format covers HCP Terraform execution and additional plan
features. The TypeScript CLI also applies Terraform-generated plans using their archived
configuration, variables, and provider values. These plans can include nested and
indexed modules, managed resources, data sources, check-scoped data, lifecycle and
output conditions, variable validations, dynamic blocks, replacement triggers, provider
actions, and provisioners. ID-based imports, same-type resource and module moves,
recorded drift, targeted and refresh-only snapshots, and `terraform_data` store values
are preserved. Additional features are identified before state changes. Saved plans
contain sensitive information and should be stored securely. Plain `show` displays state
with sensitive values redacted using state marks and provider schemas. Nested blocks
retain their Terraform layout, and sensitive set blocks are displayed with their
contents hidden. `show -json` includes the underlying values and sensitivity metadata,
so treat its output as sensitive.

Human-readable plans show changed attributes and outputs, including values known after
apply, nested provider blocks, and sensitive-value markers. Dynamic blocks expand
against provider schemas in resources, data sources, and provider configurations. They
support nested iterators, labels, and unknown collections in plans, with schema-aware
decoding for native and JSON configurations.

The `validate` command checks configuration syntax and installed provider schemas, and
runs provider validation for configured resources and data sources without initializing
a backend or reading remote resources. Initialize modules and providers with
`init -backend=false` before validating configurations that use them. Repeated `-var`
and `-var-file` options provide values for constant module inputs. `validate -json`
emits versioned diagnostics with source ranges and excerpts for source-located issues.
Validation includes test files in the configuration root and `tests/`; use `-no-tests`
or `-test-directory=PATH` to adjust test file discovery.

The `test` command runs HCL `.tftest.hcl` and JSON `.tftest.json` files with
`command = plan` or `command = apply`. Each run evaluates assertions against its planned
or applied values. Each file has temporary state, and apply runs finish with a cleanup
plan for resources created during the file.

Use `test { parallel = true }` to run independent blocks concurrently.
`-run-parallelism=N` limits concurrent runs, while `-parallelism=N` limits operations
within each run. A run can select an alternate module with a `module` block or choose a
separate state with `state_key`. Initialize alternate modules with `init`, using the
same `-test-directory=PATH` selection when applicable.

Inline `mock_provider`, `mock_resource`, and `mock_data` blocks use installed provider
schemas to generate computed values. Resource, data, and module overrides can supply
values for individual targets. Test files can configure providers, select provider
configurations per run, use earlier run outputs, expect condition failures, and set
refresh and replacement planning options. Use `-json` for a stream of test events and
`-verbose` to include plan and state details.

The `query` command lists resources through providers that support resource identities
and list operations. Define lists in `.tfquery.hcl` or `.tfquery.json` files alongside
the configuration. Each provider defines its own list configuration attributes.

```hcl
list "aws_instance" "examples" {
  provider         = aws
  limit            = 10
  include_resource = true
}
```

Use `query -json` for structured results or `query -generate-config-out=generated.tf` to
write import and resource configuration to a new file. Query expressions can reference
variables, locals, other query results, planned resources, data sources, and module
outputs. The query evaluates its dependencies without applying changes or writing state.
Use `validate -query` to include query configuration in validation. JSON results can
contain sensitive values and should be handled accordingly.

## HCL parser

The parser is also available as a library:

```ts
import { parseHcl } from 'terraform-typescript/hcl';

const result = parseHcl(`
variable "region" {
  default = "example-region"
}
`, 'main.tf');

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.error(diagnostic.message);
  }
}
```
