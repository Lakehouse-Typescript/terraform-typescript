# terraform-typescript

Build Terraform configurations and infrastructure workflows with a
TypeScript implementation of Terraform's configuration language and core.

[Quick start](#quick-start) · [Development](#development) · [License](LICENSE)

## Quick start

Install the CLI with Node.js 22.19 or later.

```sh
npm install terraform-typescript
npx terraform-ts version
```

See [Development](#development) for the available CLI commands.

<details>
<summary>Contents</summary>

- [Quick start](#quick-start)
- [Development](#development)
- [Compatibility foundation](#compatibility-foundation)
- [Module and provider installation](#module-and-provider-installation)
- [Provider-defined functions](#provider-defined-functions)
- [Specification sources](#specification-sources)

</details>

The project starts with the native HCL parser and a command-line foundation.
Its compatibility target follows Terraform CLI 1.17.3 and the HCL 2 syntax
specifications. Source files are parsed into a source-located syntax tree so
later stages can evaluate expressions, construct dependency graphs, plan
changes, and manage state.

## Development

To build and test a local checkout, use Node.js 22.19 or later.

```sh
npm ci
npm run build
npm test
npm run test:coverage
npm run test:coverage -- --check
node dist/cli.js version
node dist/cli.js version -json
node dist/cli.js init
node dist/cli.js validate
node dist/cli.js test
node dist/cli.js query -json
node dist/cli.js fmt -check -recursive
node dist/cli.js stacks fmt -check -recursive
node dist/cli.js stacks init
node dist/cli.js stacks validate -json
node dist/cli.js stacks list -organization-name=example -json
node dist/cli.js console
node dist/cli.js graph
node dist/cli.js import aws_instance.example i-abcd1234
node dist/cli.js state list
node dist/cli.js state rm -dry-run terraform_data.example
node dist/cli.js state mv 'aws_instance.old[0]' 'aws_instance.new[0]'
node dist/cli.js plan
node dist/cli.js apply
node dist/cli.js output
node dist/cli.js providers schema -json
node dist/cli.js providers mirror ./provider-mirror
node dist/cli.js providers lock -platform=linux_amd64
node dist/cli.js metadata functions -json
```

The coverage command writes an HTML report to `coverage/` and a JSON summary to
`coverage/coverage-summary.json`. Use `--check` to require 99% coverage for
lines, statements, functions, and branches. Pass test file paths after `--` to
measure a focused set of tests.

`metadata functions -json` reports function descriptions, parameter types,
nullability, and return types for editor integrations.

`version -json` reports the Terraform compatibility target, platform, and locked
provider selections. The command reads the local lock file and works offline.

The `fmt` command formats `.tf`, `.tfvars`, test, mock, and query HCL files. It
supports recursive discovery, standard input, check mode, and unified diffs.
It preserves inline layouts and normalizes block labels, legacy variable types,
and interpolation-only arguments.

Use `stacks init` to download module and Stack sources and lock provider
versions and checksums. It supports local sources, Git repositories, HTTPS
archives, and registry sources. Use `-upgrade` to select newer compatible
provider versions.

The `stacks validate` command checks component inputs, dependencies, provider
configurations, and output types. Place a `.terraform-version` file alongside
the root component and deployment files, then run `stacks init` before
validation. Use `-json` for machine-readable diagnostics.

The `stacks fmt` command formats `.tfcomponent.hcl` and `.tfdeploy.hcl` files.
It supports recursive discovery, standard input, check mode, and unified diffs.
Use `stacks providers-lock` to record provider versions and checksums from
component configurations. Repeat `-platform=OS_ARCH` to select target platforms,
or use `-json` for machine-readable output.

The Stack commands also manage HCP Terraform configurations and deployments.
Set `TF_STACKS_ORGANIZATION_NAME`, `TF_STACKS_PROJECT_NAME`, and
`TF_STACKS_STACK_NAME` to select a Stack by name. Use `TF_STACKS_HOSTNAME` to
select a host and configure credentials through Terraform's credential settings
or `TF_STACKS_TOKEN`.

```sh
node dist/cli.js stacks create -with-template
node dist/cli.js stacks configuration upload -speculative -json
node dist/cli.js stacks configuration show -json
node dist/cli.js stacks deployment-group list -configuration-id=stc-example -json
node dist/cli.js stacks deployment-run show -deployment-run-id=sdr-example -json
```

Use `configuration fetch` to fetch a VCS configuration, and the
`deployment-group` and `deployment-run` commands to approve plans, rerun
deployments, or follow their progress. `deployment-step artifacts` retrieves
plan, apply, or debug artifacts. Each command provides `-help` for its options.

Use `-target` with `plan`, `apply`, `destroy`, or `refresh` to select resource
and module addresses. Repeat the option to select several addresses. Indexed
addresses select individual instances, and planning includes the dependencies
needed for the selected work.

```sh
node dist/cli.js plan -target=terraform_data.example
node dist/cli.js plan '-target=module.app["production"].terraform_data.example'
```

Destroy targeting includes dependent resources, including dependencies recorded
in state. Targeted plans show a warning and are useful for focused recovery.
Run a full plan afterward to review the complete configuration.

Use `-parallelism=N` with `plan`, `apply`, `destroy`, `refresh`, or `test` to limit
concurrent operations. The default is 10. Dependencies are respected at every
setting, and state updates are saved in sequence.

```sh
node dist/cli.js plan -parallelism=4 -out=plan
node dist/cli.js apply -parallelism=4 plan
```

For local state, `-state=PATH` selects the input file, `-state-out=PATH`
selects the output file, and `-backup=PATH` selects the backup of the previous
output. Use `-backup=-` to disable the backup. Saved plans use the state
selected when they are applied. Remote backends use their configured storage.

```sh
node dist/cli.js plan -state=source.tfstate -out=plan
node dist/cli.js apply -state=source.tfstate -state-out=next.tfstate plan
```

Use `plan -generate-config-out=generated.tf` to generate resource configuration
for root import blocks that have no resource configuration yet. The destination
must be a new file. Review the generated HCL before applying, and provide values
for sensitive or write-only attributes as needed. Imports into modules or
indexed resource instances use their existing resource configuration.

```sh
node dist/cli.js plan -generate-config-out=generated.tf -out=plan
node dist/cli.js show -json plan
```

`show` also reads Terraform 1.17.3 saved-plan archives, including resource
changes, drift, outputs, checks, and provider actions. Use `show -json` for the
structured representation. Provider-backed plans use the corresponding
installed provider schemas. The TypeScript CLI creates Terraform-compatible
archives for supported local and configured backend plans, including managed provider resources,
modules, data reads, check-scoped provider data, assertions, lifecycle and output
conditions, variable validations, targeted operations, provider actions, and
resource and removed-block provisioners, ephemeral input variables, and provider
ephemeral resources.
Both CLIs can show and apply these archives. Regular and refresh-only archives
preserve recorded resource drift, deletions, and data snapshots. Targeted archives preserve
unrelated state and outputs, including values from unselected module instances. Saved plans preserve
known and deferred `terraform_remote_state` reads, including check-scoped reads.
The TypeScript JSON format covers HCP Terraform execution and additional plan features.
The TypeScript CLI also applies
Terraform-generated plans using their archived configuration, variables,
and provider values. These plans can include nested and indexed modules,
managed resources, data sources, check-scoped data, lifecycle and output
conditions, variable validations, dynamic blocks, replacement triggers, provider
actions, and provisioners. ID-based imports, same-type resource and module moves, recorded
drift, targeted and refresh-only snapshots, and `terraform_data` store values
are preserved.
Additional features are identified before state changes.
Saved plans contain sensitive information and should be stored securely.
Plain `show` displays state with sensitive values redacted using state marks and
provider schemas. Nested blocks retain their Terraform layout, and sensitive set
blocks are displayed with their contents hidden. `show -json` includes the
underlying values and sensitivity metadata, so treat its output as sensitive.

Human-readable plans show changed attributes and outputs, including values
known after apply, nested provider blocks, and sensitive-value markers. Dynamic blocks expand against
provider schemas in resources, data sources, and provider configurations.
They support nested iterators, labels, and unknown collections in plans, with
schema-aware decoding for native and JSON configurations.

The `validate` command checks configuration syntax and installed provider
schemas, and runs provider validation for configured resources and data sources
without initializing a backend or reading remote resources. Initialize modules
and providers with `init -backend=false` before validating configurations that
use them. Repeated `-var` and `-var-file` options provide values for constant
module inputs. `validate -json` emits versioned diagnostics with source ranges
and excerpts for source-located issues. Validation includes test files in the
configuration root and `tests/`; use `-no-tests` or `-test-directory=PATH` to
adjust test file discovery.

The `test` command runs HCL `.tftest.hcl` and JSON `.tftest.json` files with
`command = plan` or `command = apply`. Each run evaluates assertions against
its planned or applied values. Each file has temporary state, and apply runs
finish with a cleanup plan for resources created during the file.

Use `test { parallel = true }` to run independent blocks concurrently.
`-run-parallelism=N` limits concurrent runs, while `-parallelism=N` limits
operations within each run. A run can select an alternate module with a
`module` block or choose a separate state with `state_key`. Initialize
alternate modules with `init`, using the same `-test-directory=PATH` selection
when applicable.

Inline `mock_provider`, `mock_resource`, and `mock_data` blocks use installed
provider schemas to generate computed values. Resource, data, and module
overrides can supply values for individual targets. Test files can configure
providers, select provider configurations per run, use earlier run outputs,
expect condition failures, and set refresh and replacement planning options.
Use `-json` for a stream of test events and `-verbose` to include plan and
state details.

The `query` command lists resources through providers that support resource
identities and list operations. Define lists in `.tfquery.hcl` or
`.tfquery.json` files alongside the configuration. Each provider defines its
own list configuration attributes.

```hcl
list "aws_instance" "examples" {
  provider         = aws
  limit            = 10
  include_resource = true
}
```

Use `query -json` for structured results or `query -generate-config-out=generated.tf`
to write import and resource configuration to a new file. Query expressions can
reference variables, locals, other query results, planned resources, data sources,
and module outputs. The query evaluates its dependencies without applying changes
or writing state. Use `validate -query` to include query configuration in validation.
JSON results can contain sensitive values and should be handled accordingly.

The parser is also available as a library:

```ts
import { parseHcl } from 'terraform-typescript/hcl';

const result = parseHcl(`
variable "region" {
  default = "eu-central-1"
}
`, 'main.tf');

if (result.diagnostics.length > 0) {
  for (const diagnostic of result.diagnostics) {
    console.error(diagnostic.message);
  }
}
```

## Compatibility foundation

Configuration parsing follows the HCL information model and native syntax.
Native `.tf` and JSON `.tf.json` files decode into the same source-located
configuration tree. The JSON reader preserves property order, duplicate
properties, exact numeric text, and source ranges while decoding expressions
and block labels.

Quoted templates support nested expressions, loop variables, whitespace
trimming, and Unicode escapes. Their references participate in dependency
ordering and plan JSON output.

Configuration files named `override.tf`, `override.tf.json`, or ending in
`_override.tf` or `_override.tf.json` are applied in filename order after
primary files. Overrides can update existing variables, locals, outputs, modules,
resources, data sources, and provider configurations. Terraform settings include
backend replacement and individual required-provider entries.

Variable values are loaded from `TF_VAR_` environment variables, then
`terraform.tfvars`, `terraform.tfvars.json`, and alphabetically ordered
`*.auto.tfvars` and `*.auto.tfvars.json` files. Repeated `-var` and `-var-file`
options take precedence in the order supplied. Text inputs use literal parsing
for primitive and untyped variables and HCL parsing for complex and `any` types.
The console uses the same variable loading and type conversion as planning.
It evaluates the current state by default. Use `-plan` to inspect planned values,
`-scope=module.child[0]` to select a module instance, or `-state=path` to read an
alternate local state file. Console evaluation leaves state unchanged. Piped input
returns the final expression result. The console-only `type` function displays
the inferred type of a value.
Path expressions follow Terraform's module and launch-directory semantics.
Relative file functions read from the working directory, and `path.module` can
locate files belonging to a child module.
Terraform core version constraints in `required_version` are checked during
initialization, validation, and planning, including in child modules. Constraints
can be combined across Terraform blocks and replaced by override files. The
compatibility version is exported as `TERRAFORM_CORE_VERSION`.

Expression evaluation preserves Terraform's collection types, splat behavior,
Unicode grapheme handling, and 512-bit numeric precision. JSON encoding uses
Terraform's key ordering and escaping.

The CLI includes `version`, recursive module and provider initialization
through `init`, provider-backed `import`, Terraform configuration formatting
through `fmt`, `validate`, `console`, `graph`, local
state inspection and address-based removal with dry runs and backups, workspace
selection reporting, resource state moves with dry runs and backups, `plan`,
`apply`, `destroy`, `show`, and `output`. The graph command emits Graphviz DOT
by default and Mermaid with `-format=mermaid` for recursively loaded modules
and resource or data instances with known `count` and `for_each` values. Indexed
references connect to matching instances, and unknown expansions remain visible
at their block addresses. Pass `-var NAME=VALUE` or `-var-file=PATH` to resolve
instance keys from explicit inputs. The local plan/apply workflow manages root and
child-module `terraform_data`, provider resources, and provider data sources
through installed protocol v5/v6 providers. Resource, data-source, and module
blocks support `count` and `for_each`, with per-instance scopes, keyed state
addresses, and grouped tuple or object values. Child modules inherit and map
provider configurations, resolve inputs from parent resource and module results
as operations complete, and save fully qualified resource state addresses.
Counted and keyed modules receive provider configurations from their callers.
Provider configurations can use resource, data-source, and child-module
outputs. Planning resolves their dependencies in order and preserves unknown
values until the corresponding operations complete.
The workflow includes provider state
refresh and schema upgrades, plan-time and apply-time data source reads,
replacement, deletion, saved plans, root outputs, and local state snapshots.
Pass `-replace=ADDRESS` to `plan` or `apply` to recreate a selected provider or
`terraform_data` instance; repeat the option to replace several instances,
including instances inside child modules.
Pass `-refresh=false` to plan against stored managed-resource state while
retaining provider schema upgrades and configuration-driven data-source reads.
Plans created this way can be applied directly, and JSON plan display uses plans
created with resource refresh enabled.
Pass `-minimal-refresh` to plan or apply to refresh managed resources whose
initial plans indicate changes. Unchanged and deleted resources use stored state,
so their external drift may remain undiscovered. This option also supports destroy
plans and requires HCP Terraform API version 2.7 or later for remote execution.
Pass `-compact-warnings` to plan or apply to show warning summaries and source
locations. JSON output retains the full diagnostic details.
Use `init -plugin-dir=PATH` to install providers from a local filesystem mirror.
Repeat the option to search multiple mirrors in order. Explicit directories
take precedence over configured installation sources.
`plan -refresh-only` reviews managed-resource state and root-output updates from
provider refreshes. `apply -refresh-only` applies those state updates, and
`refresh` provides the auto-approved refresh workflow.
`plan -detailed-exitcode` returns 0 for a successful plan without changes, 2 for
a successful plan with changes, and 1 for an error.
`validate -json` emits versioned validation results with diagnostic counts,
source ranges, and excerpts for source-located diagnostics.
`plan -json` emits the versioned machine-readable UI stream with planned
changes, change summaries, output actions, and diagnostics; it disables input.
`apply -json` emits the same versioned stream with apply summaries, final root
outputs, and diagnostics. It disables input and accepts a saved plan or
`-auto-approve`; final outputs preserve sensitivity metadata.
Provider data-source results are stored with the state and refreshed as their
configuration changes.

The built-in `terraform_remote_state` data source reads root outputs from local,
S3, HTTP, GCS, AzureRM, PostgreSQL, Consul, Kubernetes, OCI, OSS, COS, in-memory,
and HCP Terraform state backends. It supports named workspaces, default
output values, and the same instance expansion and dependency handling as other
data sources. Reads are captured in saved plans and refreshed during apply when
their configuration depends on a changing resource.

```hcl
data "terraform_remote_state" "network" {
  backend = "local"
  config = {
    path = "../network/terraform.tfstate"
  }
}

output "network_id" {
  value = data.terraform_remote_state.network.outputs.network_id
}
```

Resource lifecycle blocks support `create_before_destroy`, `ignore_changes`,
`replace_triggered_by`, `prevent_destroy`, preconditions, and postconditions.
`create_before_destroy` propagates to resource dependencies and retains the
previous object in state until its replacement is ready. A later apply can
finish cleanup if creation or destruction fails. `ignore_changes` accepts
attribute paths or `all`, and `replace_triggered_by` accepts managed-resource
references, including indexed instances and attribute paths.

Preconditions run before a resource operation. Postconditions
run when the resource result is available and stop dependent operations if the
condition fails. Output blocks support preconditions as well. Conditions whose
values are known only after apply are checked during apply.

Check blocks evaluate assertions after planning and applying resources. Failed
assertions produce warnings, and scoped data sources are read again during
apply. Check results are included in plan and state JSON.

```hcl
resource "terraform_data" "example" {
  input = "ready"

  lifecycle {
    create_before_destroy = true
    prevent_destroy = true

    postcondition {
      condition     = self.output == "ready"
      error_message = "The resource must be ready."
    }
  }
}
```

The destroy protection applies while the resource remains in the configuration.
Refresh-only plans report failed conditions as warnings. Sensitive condition
messages are kept out of diagnostics.

The `terraform_data` resource supports a `store` block for retaining a
write-only input as an output. Set `sensitive = true` to use
`store.sensitive_output`, and set `version` to control when the stored
value changes. Set `replace = true` to replace the resource when the stored
value changes. The write-only input accepts ephemeral values.

```hcl
resource "terraform_data" "token" {
  store {
    input     = var.service_token
    sensitive = true
    version   = var.token_revision
  }
}

output "token" {
  value     = terraform_data.token.store.sensitive_output
  sensitive = true
}
```

The stored output is retained in state. Use a secure state backend for
sensitive values.

The test suite runs with `npm test`. Set `TERRAFORM_REFERENCE` to a Terraform
executable for the optional reference comparison. Set
`TERRAFORM_TEST_PROVIDER_DIR` to an initialized directory containing the
HashiCorp Random and Local providers to include provider-backed tests.
Set `TERRAFORM_TEST_NULL_PROVIDER_DIR` to an initialized directory containing
HashiCorp Null 3.2.4 to compare `null_resource` migrations.
Build `tests/fixtures/move-provider` with Go 1.25 or later and set
`TERRAFORM_TEST_MOVE_PROVIDER` to the executable to compare provider state moves
against Terraform.

The `providers` command displays provider requirements by installed module and
from the active workspace state.
The `modules` command displays nested module declarations and resolved versions
as a tree or with `-json`.
The `get` command installs root and nested module sources, and `-update` checks
installed modules for compatible upgrades.
The `state identities -json` command lists stored resource identity objects by
instance address, with resource, module, ID, and state-file filters.
Provider resource identities are preserved through refresh, planning, apply,
and schema upgrades. Supported saved plans carry identities across both
CLIs, including identity-based imports.
For provider-backed resources, `state show ADDRESS` uses the installed provider
schema to render typed values, schema-defined attribute order, and sensitivity;
`-json` returns machine-readable values, sensitivity, and diagnostics. The
built-in `terraform_data` resource uses its built-in state representation.
The `taint` and `untaint` commands update the saved status of a managed resource
instance, with state locking, backup, and legacy local state file options.
`workspace select -or-create NAME` creates and selects a workspace when it is
not already present.
`workspace new -state=PATH NAME` seeds the new workspace from an existing state
snapshot.
The `providers lock` command records package checksums for the current or
selected target platforms. It preserves existing version selections, and can
collect checksums from origin registries, a filesystem mirror, or an HTTPS
network mirror. Provider addresses can be supplied to update a selected set.

The `providers mirror` command downloads packages from provider origin
registries for the current platform or selected `-platform=OS_ARCH` targets,
follows the provider lock file by default, and generates network mirror JSON
indexes. Pass `-lock-file=false` to select the newest compatible provider
versions. Use `-var` and `-var-file` to resolve constant module source and
version values.

An S3 backend stores state at the configured bucket and key, maps workspaces
through `workspace_key_prefix`, and supports native S3 lock files with
`use_lockfile = true`. Existing configurations can use `dynamodb_table` for
state locking and checksum consistency; native S3 and DynamoDB locks can run
together. AWS credentials can come from backend settings, shared profiles,
assumed roles, or the AWS SDK credential chain. Complete a partial
backend configuration with `terraform-ts init -backend-config=backend.hcl` or
`-backend-config=NAME=VALUE`; initialized settings are reused by later commands.
Use `terraform-ts init -migrate-state` to copy existing workspace state to a
new backend. Add `-force-copy` to confirm migration in noninteractive runs;
the source state remains available after the copy.

An HTTP backend stores state through a REST endpoint configured with `address`.
It supports Basic authentication, configurable state update methods, optional
lock and unlock endpoints, request retries, custom CA certificates, and mTLS.
The HTTP backend targets Terraform's default workspace.

A GCS backend stores state as Cloud Storage objects under the configured
`prefix`, with a state object for each workspace and generation-checked lock
objects. It supports Application Default Credentials, credential files or JSON,
access tokens, service-account impersonation, customer-supplied encryption keys,
and Cloud KMS encryption.

An AzureRM backend stores state in Azure Blob Storage, maps named workspaces to
`key` plus `env:<workspace>`, and locks state with blob leases and lock metadata.
It supports access keys, SAS tokens, Microsoft Entra authentication through
service principals, OIDC, managed identity, Azure CLI, and AKS workload identity.
The backend can look up storage access keys and DNS-zone blob endpoints through
Azure Resource Manager, and can create snapshots before state updates.
Use `metadata_host` or `ARM_METADATA_HOSTNAME` to discover endpoints for a
custom Azure cloud. The discovered endpoints also support Microsoft Entra
authentication and Resource Manager lookups.

The PostgreSQL backend stores each workspace in a `states` table and uses
PostgreSQL advisory locks. Set `PG_CONN_STR` to a PostgreSQL connection string
and choose a schema in the configuration.

```hcl
terraform {
  backend "pg" {
    schema_name = "team_state"
  }
}
```

The backend also supports standard PostgreSQL connection environment variables,
`schema_name` through `PG_SCHEMA_NAME`, and the `skip_schema_creation`,
`skip_table_creation`, and `skip_index_creation` settings. Their environment
variables use the `PG_SKIP_` prefix. Advisory locks follow the lifetime of the
owning database connection.

The Consul backend stores state at a configured KV path. Named workspaces use
the `-env:<workspace>` suffix. Set `CONSUL_HTTP_ADDR` for the server address
and `CONSUL_HTTP_TOKEN` for an ACL token when required.

```hcl
terraform {
  backend "consul" {
    path = "terraform/team/state"
    gzip = true
  }
}
```

Consul sessions coordinate state locks, and compare-and-set transactions protect
state updates. The backend supports HTTPS, client certificates, HTTP Basic
authentication, and datacenter selection. Large states are stored in chunks.

The Kubernetes backend stores state in Secrets and coordinates operations with
Lease resources. Set `config_path` to a kubeconfig file or use
`in_cluster_config` inside a Kubernetes pod.

```hcl
terraform {
  backend "kubernetes" {
    secret_suffix = "team"
    config_path   = "~/.kube/config"
    namespace     = "default"
  }
}
```

The backend supports kubeconfig contexts, service-account tokens, client
certificates, exec credential plugins, and additional labels. Large states are
split across Secrets.

The OCI backend stores state in Object Storage and uses conditional lock objects.
API key authentication can use the OCI configuration file or explicit settings.
Instance principals, security tokens, resource principals, and OKE workload
identity are also supported. Set `kms_key_id` or customer encryption settings to
select an encryption key.

```hcl
terraform {
  backend "oci" {
    namespace = "your-namespace"
    bucket    = "team-state"
    region    = "us-ashburn-1"
  }
}
```

The Alibaba OSS backend stores state in a bucket. A TableStore table with a
string primary key named `LockID` enables state locks and checksum tracking.
Credentials can come from environment variables, an Alibaba profile, or an ECS
role. Enable `encrypt` to use server-side encryption.

```hcl
terraform {
  backend "oss" {
    bucket                   = "team-state"
    region                   = "cn-beijing"
    tablestore_endpoint     = "https://team.cn-beijing.ots.aliyuncs.com"
    tablestore_instance_name = "team"
    tablestore_table         = "state-locks"
    encrypt                  = true
  }
}
```

The Tencent COS backend stores state and lock files in a bucket. Tencent tags
coordinate lock creation. Server-side encryption is enabled by default. The
backend supports secret keys, shared profiles, CAM roles, and assumed roles.

```hcl
terraform {
  backend "cos" {
    bucket = "team-state-1234567890"
    region = "ap-guangzhou"
  }
}
```

The `inmem` backend shares state and locks across backend instances in one
process. It is useful for embedded workflows and tests. Each CLI invocation
starts with a fresh store. Set `lock_id` to initialize a locked state for tests.

HCP Terraform supports state storage and remote runs for configurations using a
`cloud` block or the `remote` backend. Set the workspace execution mode to
Local to run plans and applies on your machine. Remote and agent execution modes
run them in the workspace.

```hcl
terraform {
  cloud {
    organization = "my-organization"
    workspaces { name = "production" }
  }
}
```

Run `terraform-ts login` and `terraform-ts init` to connect. Cloud workspace
mappings also support tag lists, tag maps, and a project name. Set `TF_WORKSPACE`
to select a tagged workspace during initialization. A `remote` backend can map
workspaces by name or prefix. State updates use HCP workspace locks, and an
upload requiring recovery leaves the workspace locked. After reviewing the
latest state, use `terraform-ts force-unlock -force ORGANIZATION/WORKSPACE` to
release the lock.

Remote runs upload the configuration root, respecting `.terraformignore`.
Use `plan -out=plan` to save a remote run bookmark and `apply plan` to approve
that run. Use the workspace's VCS workflow for applies when the workspace is
connected to a repository. Remote runs use the workspace's parallelism settings.

Planning and applying support `-lock-timeout=DURATION` for lock contention and
`-lock=false` for backends that permit unlocked writes. HCP state writes use a
workspace lock.

The `import` command resolves configured resource addresses, calls the provider
import and read operations, and saves imported resources with local state
locking and a backup snapshot.
The `state mv` command moves modules, same-type resource bindings, and individual
instances while preserving their current and deposed objects. Module moves
include nested state and retain instance keys.
The `state push PATH` command validates a state snapshot before updating local,
S3, HTTP, GCS, or AzureRM state. It checks lineage and serial values, and
`-force` enables an intentional overwrite. Remote state edits keep a local
backup snapshot. The `force-unlock LOCK_ID` command checks the supplied ID
against S3 or GCS lock objects, DynamoDB lock records, and Azure blob leases, or
sends it to an HTTP unlock endpoint.
`moved` blocks carry module and resource address refactors through the plan/apply workflow
and show each state address transition in the plan, including moves within
child-module instances and between nested modules. Provider configurations are
rebound to the destination module when the plan is applied. Deposed objects follow their instance and retain their
planned cleanup. When a target provider
advertises Protocol v5 or v6 `MoveResourceState` support, cross-type
managed-resource moves use the provider's state conversion and save the
converted snapshot before apply operations run. The built-in `terraform_data`
resource can also receive state from `hashicorp/null` resources. Adding or
removing `count` preserves the first instance when no explicit move overrides it.

Root and child-module `removed` blocks support resource, data-source, and module address
selection. Setting `lifecycle.destroy = false` records a state-only forget
action, while managed resource targets with the default destroy behavior use
their planned delete lifecycle. Forget actions are preserved in saved plans
and summaries.

Resource `file`, `local-exec`, and `remote-exec` provisioners run after resource
creation and immediately before configured destruction, including provider
resources and `terraform_data`. Creation provisioners persist a tainted resource
state when they fail, so the next plan replaces the incomplete instance. File
provisioners upload file contents, files, and directories over SSH or WinRM.
Provisioner expressions resolve `self` from the saved applied or prior resource
value. SSH connections support signed user certificates, prioritized agent
identities, and Terraform's private-key, password, and agent authentication
order. Connections can route through a configured bastion host and HTTP, HTTPS,
or SOCKS5 proxies. SSH host-key settings verify pinned public keys and
CA-signed OpenSSH host certificates for target and bastion connections. WinRM
connections support Basic or NTLM authentication over HTTP or HTTPS, custom CA
certificates, and certificate validation settings.

```hcl
moved {
  from = aws_instance.old
  to   = aws_instance.new
}
```

```hcl
removed {
  from = aws_instance.legacy

  lifecycle {
    destroy = false
  }
}
```

Configuration `import` blocks also participate in planning and apply. They
support `for_each`, known resource IDs, and typed identities from Protocol v6
providers. Plans refresh imported resources against the provider, replan the
configuration against the imported state snapshot, and show the target
addresses as imports. Import blocks can target configured resources in their
own module or its child modules, including `terraform_data` resources.

```hcl
import {
  for_each = var.instance_ids
  to       = aws_instance.example[each.key]
  id       = each.value
}
```

When a plan includes provider-backed operations, provider resources, data
sources, and `terraform_data` share one dependency graph, with each completed
resource operation written to state.
Data-source reads update stored state. The `plan -detailed-exitcode` status
reflects planned infrastructure changes, output changes, and deferred reads.
Variable inputs follow Terraform's file, environment, and CLI precedence, with
type conversion and variable validation blocks.
Provider ephemeral resources support dependency-ordered opens, renewal, and
close after their final dependent operation. Ephemeral values pass through
child-module variables and outputs marked `ephemeral = true`, including
provider configuration. Ephemeral values stay out of saved plans and state, and
saved plans request required ephemeral input variables again when applied.
Both CLIs exchange saved plans using provider ephemeral resources, including
deferred opens and ephemeral module outputs. Unused ephemeral resources open and close during normal and refresh-only
operations without marking the plan changed. Both CLIs can apply saved
plans with ephemeral inputs supplied through environment variables, variable
files, or `-var` arguments. Ordinary inputs
retain their planned values during apply.

Provider actions can be invoked directly with `plan -invoke=ADDRESS` or
`apply -invoke=ADDRESS`, or attached to resource lifecycle events with
`action_trigger` blocks. Lifecycle triggers support create, update, and destroy
events, indexed action instances, conditions for create and update, and the
`halt`, `continue`, and `taint` failure modes. Action invocations are included
in saved plans and JSON output.

The included action provider fixture can be used to try a lifecycle trigger.

```hcl
terraform {
  required_providers {
    test = { source = "example/test" }
  }
}

action "test_record" "record" {
  config {
    path    = "./events.log"
    message = "Created ${caller.input}"
  }
}

resource "terraform_data" "example" {
  input = "example"

  lifecycle {
    action_trigger {
      events = [after_create]
      actions = [action.test_record.record]
    }
  }
}
```

Build the fixture in `tests/fixtures/action-provider` with Go 1.25 or later and
configure a provider development override for `registry.terraform.io/example/test`.
Set `TERRAFORM_TEST_ACTION_PROVIDER` to the built executable to run the action
integration tests. Set `TERRAFORM_REFERENCE` to a Terraform 1.17.3 executable
to also run the reference comparisons.

## Module and provider installation

The `init` command installs nested local, registry, Git, and HTTP-distributed
modules recursively, records the installed module tree in
`.terraform/modules/modules.json`, and gathers provider requirements from the
loaded module tree.

Provider initialization resolves provider version constraints across every
matching installation method and selects the newest compatible package. It
supports direct origin registries, packed and unpacked filesystem mirrors,
HTTPS network mirrors, and Terraform's implied local mirror directories, with
provider include and exclude patterns. Origin registry archives are verified
against registry checksums and signed checksum manifests when supplied. Mirror
hashes and provider lockfile checksums are verified before installation.

Provider and private module registry credentials can come from CLI
`credentials` blocks, `credentials.tfrc.json`, host-specific `TF_TOKEN_*`
environment variables, or a configured credentials helper. Authorization is
applied to registry metadata requests and host-matched HTTPS module sources.
Initialization installs the current platform package under
`.terraform/providers` and records provider versions and checksums in
`.terraform.lock.hcl`. The `-upgrade` and `-lockfile=readonly` options control
provider selection and lockfile updates.

Use `terraform-ts login [hostname]` to save an API token for a Terraform service.
The default host is `app.terraform.io`. Login supports the service's OAuth
authorization-code flow and the HCP token page. Tokens are saved in
`credentials.tfrc.json` or the configured credentials helper. Use
`terraform-ts logout [hostname]` to remove the locally stored token.

The `providers mirror` command creates packed packages for one or more
platforms and merges their indexes with packages already in the target
directory, so the directory can serve as a filesystem or network mirror.

The `providers lock` command adds verified package hashes to
`.terraform.lock.hcl` for each selected platform. It keeps existing provider
versions and retains lock entries for providers outside the requested set.

The `providers schema -json` command launches providers required by the current
configuration and its child modules, then returns their schemas in Terraform's
machine-readable format.
It reads provider versions from `.terraform.lock.hcl` and resolves installed
binaries from the project provider directory, the configured plugin cache, or
the standard local plugin directory. Protocol v5 and v6 providers share the
same schema output. Installed providers can also participate in root module
`plan`, `apply`, and `destroy` operations. Provider-produced resource state and
root outputs are saved to the active local workspace snapshot.

The provider protocol definitions are included from the Terraform 1.17.3
release, with their Mozilla Public License notice in `proto/LICENSE`.

## Provider-defined functions

Declare a provider in `required_providers` to use its functions in expressions.
For example, the built-in Terraform provider can encode a value as HCL.

```hcl
terraform {
  required_providers {
    terraform = {
      source = "terraform.io/builtin/terraform"
    }
  }
}

output "encoded" {
  value = provider::terraform::encode_expr({ name = "example" })
}
```

Installed providers can expose functions through their protocol schemas.
Functions support typed and variadic arguments, unknown values, sensitivity,
module-local provider names, and saved-plan evaluation.

## Specification sources

- [HCL syntax-agnostic information model](https://github.com/hashicorp/hcl/blob/main/spec.md)
- [HCL native syntax specification](https://github.com/hashicorp/hcl/blob/main/hclsyntax/spec.md)
- [HCL JSON syntax specification](https://github.com/hashicorp/hcl/blob/main/json/spec.md)
- [Terraform CLI 1.17.3 release](https://github.com/hashicorp/terraform/releases/tag/v1.17.3)
- [Terraform provider protocol](https://developer.hashicorp.com/terraform/plugin/terraform-plugin-protocol)
