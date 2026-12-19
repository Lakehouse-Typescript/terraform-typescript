# Roadmap

The implementation grows from configuration syntax into a complete
Terraform-compatible infrastructure workflow.

## Configuration foundation

- [x] Validate Terraform core version constraints across configuration files,
  overrides, and child modules during initialization, validation, and planning.
- [x] Match Terraform expression handling for splats, Unicode strings,
  collection conversions, JSON encoding, and 512-bit numeric arithmetic.

- [x] Load native and JSON override files after primary configuration files,
  merging supported blocks, provider requirements, and backend settings.
- [x] Apply Terraform variable-file precedence and type-aware text parsing
  consistently across planning, console evaluation, and constant module sources.
- [x] Validate variable declarations, type constraints, defaults, flags, and
  validation conditions during configuration loading.
- [x] Resolve collection `any` constraints to a shared element type and apply
  optional object defaults to null attributes.
- Parse HCL native syntax with source ranges and actionable diagnostics.
- Parse `.tf.json` while preserving property order, duplicate properties,
  numeric precision, and source ranges.
- Build the Terraform module model and validate block schemas.
- Expand expression, template, type, and built-in function coverage.
- [x] Implement additional Terraform string functions for newline handling,
  indentation, grapheme reversal, character trimming, substring checks, title
  casing, and regular-expression capture results.
- [x] Implement base-aware integer parsing, sign classification, and Unicode
  title casing while preserving the original casing of other letters.
- [x] Implement Terraform `log` and `pow` with numeric conversion and finite
  result validation.
- [x] Implement Terraform collection functions for truth reductions, chunking,
  list selection and slicing, value indexing, numeric sums, and set operations.
- [x] Implement `setproduct` Cartesian products with list ordering, mixed
  list/set result types, type unification, and statically typed empty results.
- [x] Implement `matchkeys` filtering and `transpose` map/list inversion with
  Terraform ordering and collection result types.
- [x] Implement RFC 4180 CSV decoding with header validation, typed row
  objects, quoted fields, embedded newlines, and record-width diagnostics.
- [x] Implement `tolist`, `tomap`, and `toset` conversions with inferred
  element types and nested value marks.
- [x] Implement `convert` with variable and output type constraints, including
  optional object attributes and defaults.
- [x] Preserve Terraform's deprecation diagnostics for removed `list` and
  `map` function calls.
- [x] Implement UTF-8 Base64 encoding and decoding, gzip encoding, and SHA/MD5
  string digests with Terraform string normalization.
- [x] Implement text encoding and decoding through Base64 for the character
  encodings supported by the runtime codec.
- [x] Implement RSA PKCS#1 v1.5 decryption with Base64 ciphertext and RSA
  private-key parsing.
- [x] Implement YAML decoding and encoding with scalar tags, aliases, map
  merging, single-document validation, and Terraform-style block output.
- [x] Implement query-component URL encoding and RFC 4122 version 5 UUIDs with
  the named DNS, URL, OID, and X.500 namespaces.
- [x] Implement Terraform `format` verbs, numeric precision and padding,
  positional arguments, JSON formatting, and `formatlist` sequence expansion.
- [x] Implement IPv4 and IPv6 CIDR host lookup, netmasks, subnet selection,
  and sequential subnet allocation with Terraform address parsing behavior.
- [x] Implement RFC 3339 date comparison and duration arithmetic, Terraform
  date format tokens, and current and plan timestamp functions.
- [x] Implement platform-aware `abspath`, `basename`, and `dirname` handling,
  plus leading-home-segment expansion with `pathexpand`.
- [x] Implement module-relative file reads, file hashes, and `fileset` with
  UTF-8 validation, raw-byte hashing, pattern matching, and sensitive path
  redaction.
- [x] Implement `templatefile` and `templatestring` rendering with explicit
  template variables, HCL directives, filesystem access boundaries, nested
  language functions, and recursive-call protection.

## Planning and execution

- [x] Expand dynamic provider blocks with nested iterators, labels, sensitive
  values, and unknown collections in native and JSON configurations.
- [x] Display resource and output changes in human-readable plans with
  sensitive-value masking, nested provider blocks, and exact numeric values.
- [x] Decode schema-defined nested blocks in JSON configurations and preserve
  sensitivity on complete sets during evaluation and state rendering.
- [x] Write Terraform-compatible typed sensitivity paths in state and read
  previously written paths.
- [x] Evaluate check assertions and scoped data sources during planning and
  apply, preserving warnings and check results in saved plans and state.
- [x] Defer impure `bcrypt`, `timestamp`, and `uuid` results during planning,
  while keeping `plantimestamp` fixed for the duration of each plan.
- [x] Plan and apply `terraform_data` lifecycles with saved plans, workspace
  state, and root outputs.
- [x] Target resource and module addresses, including indexed instances,
  dependency selection, state-recorded destroy dependents, and plan warnings.
- [x] Evaluate resource, data-source, and ephemeral preconditions and
  postconditions across planning and apply, with output preconditions,
  configured destroy protection, and refresh-only warnings.
- [x] Apply lifecycle ignore paths and replacement triggers across built-in
  and provider resources, including indexed instances and mixed dependency chains.
- [x] Propagate create-before-destroy through resource dependencies, retain
  deposed objects in state, and recover their cleanup on subsequent applies.
- [x] Read and write Terraform's typed dynamic values for `terraform_data`,
  preserving collection types and sensitive values across state and plan output.
- [x] Inspect installed provider schemas through protocol v5 and v6 plugins.
- [x] Plan and apply root-module provider resources through protocols v5 and v6,
  including saved plans, replacement, deletion, and local state updates.
- [x] Force replacement of selected provider and `terraform_data` instances
  with repeatable `plan` and `apply` `-replace` options, including nested modules.
- [x] Refresh provider-backed state, upgrade older resource state schemas, and
  read data sources during planning or apply when dependencies are available,
  saving values and removing retired data-source entries from state.
- [x] Read `terraform_remote_state` through local, S3, HTTP, GCS, and AzureRM
  backends, preserving typed outputs, defaults, sensitivity, workspaces, and
  deferred reads across saved plans.
- [x] Support `-refresh=false` for plan and apply while retaining schema
  upgrades and configuration-driven data-source reads.
- [x] Resolve static child-module variables, locals, inputs, and outputs into
  parent-module expressions.
- [x] Plan and apply `terraform_data` resources in static child modules with
  nested outputs, module-qualified state, and child module cleanup.
- [x] Plan and apply provider resources and data sources in static child modules
  with provider inheritance, apply-time module outputs, and fully qualified state
  addresses.
- [x] Expand resource and data-source `count` and `for_each` instances, including
  `terraform_data` and nested module calls, with keyed state and grouped outputs.
- [x] Resolve provider-backed child-module inputs and local expressions from
  parent resource results across the execution dependency graph.
- [x] Resolve resource-dependent child-module inputs in `terraform_data`
  modules through the same execution graph.
- [x] Resolve `terraform_data` values through resource-derived locals and order
  their upstream dependencies in the execution graph.
- [x] Extract resource, data-source, and module dependencies from expression
  references in string interpolations and template directives.
- [x] Plan and apply `terraform_data` and provider-backed resources together in
  one dependency graph, persisting each completed operation.
- [x] Resolve child-module input dependencies to matching resource, data-source,
  and `terraform_data` instances when their indexes are known.
- [x] Expand graph references across recursively loaded modules and resource or
  data instances when their expansion values are known.
- [x] Plan and apply configuration import blocks with `for_each`, resource IDs,
  and Protocol 6 identities, then replan provider changes against imported
  state snapshots.
- [x] Resolve import and removal blocks within individual child-module instances
  and import built-in `terraform_data` resources.
- [x] Generate root resource configuration for import blocks from provider
  schemas and imported state, with sensitive values omitted and generated
  configuration included in saved plans.
- [x] Apply root `moved` blocks for same-type resource address refactors and
  persist state transitions through the plan/apply workflow.
- [x] Run resource `file`, `local-exec`, and `remote-exec` provisioners at
  creation and configured destruction, including replacement lifecycles and
  saved `self` values; persist taint after failed create provisioners.
- [x] Upload file provisioner contents, files, and directories over SSH and
  WinRM connections.
- [x] Plan root `removed` blocks for resource, data-source, and module
  addresses, including state-only forgetting with `destroy = false` and
  persisted forget actions in saved plans.
- [x] Run removed-block `local-exec` and SSH `remote-exec` provisioners before
  provider resource and `terraform_data` deletion.
- [x] Run removed-block WinRM `remote-exec` provisioners with Basic or NTLM
  authentication, HTTP or HTTPS transport, and CA certificate settings.
- [x] Route removed-block SSH `remote-exec` connections through a bastion host
  with Terraform-compatible credential defaults and port forwarding.
- [x] Route removed-block SSH `remote-exec` connections through HTTP, HTTPS,
  and SOCKS5 proxies, including proxy authentication.
- [x] Authenticate removed-block SSH `remote-exec` connections with signed
  user certificates and prioritize matching `agent_identity` keys.
- [x] Verify OpenSSH host certificates against configured host CA keys.
- [x] Migrate cross-type managed-resource state through target providers that
  advertise Protocol v5 or v6 `MoveResourceState` support, preserving the
  provider-converted snapshot in saved plans.
- [ ] Track unknown, sensitive, and ephemeral values throughout evaluation,
  plans, and state.
- [x] Preserve direct and nested sensitive marks during traversal, provider
  schema handling, saved-plan apply, CLI rendering, and state serialization.
- [x] Support expression-level sensitive and ephemeral mark control for
  sensitive values and ephemeral collection members.
- [x] Match Terraform's mark propagation through conditionals, logical
  expressions, collection functions, and object keys.
- [x] Match Terraform's set element conversion and type unification across
  heterogeneous tuples, null values, and typed collections.
- [x] Preserve statically known result types for unknown tuple and object
  traversal, indexed collection access, and refinable collection functions.
- [x] Preserve branch type and value information when conditional expressions
  have unknown conditions.
- [x] Unify and convert conditional result types while preserving marks and
  branch error selection.
- [x] Carry ephemeral provenance through selected values and collection
  expressions while retaining marks on nested values.
- [x] Preserve ephemeral provenance during expression evaluation, allow
  ephemeral provider inputs for write-only arguments, omit write-only values
  from provider state, and protect saved plans from ephemeral values.
- [x] Retain typed non-ephemeral input values in saved plans and validate
  explicit variable overrides when applying them.
- [x] Open unused ephemeral resources during no-op plans and applies.
- [x] Exchange saved plans with provider ephemeral resources, deferred opens,
  and ephemeral module outputs in both directions.
- [x] Keep ephemeral values within variables declared as ephemeral.
- [x] Re-supply required ephemeral input values when applying saved plans.
- [x] Run provider ephemeral resources through dependency-ordered open, renew,
  and close lifecycles, then close leases after their final dependent operation.
- [x] Pass ephemeral values through child-module variables and outputs marked
  ephemeral, including inherited provider configuration during planning.

## State and modules

- [x] Install root-module providers from origin registries using version
  constraints, signed checksums, and a provider dependency lock file.
- [x] Install local, registry, Git, and HTTP-distributed child modules
  recursively and collect provider requirements across the loaded tree.
- [x] Remove local state bindings by resource, instance, or module address with
  dry-run reporting, state locking, and backups.
- [x] Move same-type local state resource bindings across resource and instance
  addresses with dry-run reporting, state locking, and backups.
- [x] List state instances in module-depth order with resource, instance, module,
  ID, and explicit state-file filters.
- [x] Emit stored resource identities as JSON with resource, module, state-file,
  and ID filters.
- [x] Report provider requirements by initialized module and from current state.
- [x] Report nested module declarations and resolved versions in tree and JSON formats.
- [x] Install root and nested module sources with `get`, including upgrade and variable options.
- [x] Import provider-managed resources by CLI address and ID, refresh imported
  state through protocol v5/v6, and save private and identity data with a local
  state lock and backup snapshot.
- [x] Install providers through configured direct, filesystem, and network
  mirrors, and resolve private registry credentials from CLI config,
  environment variables, and credentials helpers.
- [x] Create packed provider mirrors for one or more platforms, follow locked
  selections by default, and update network mirror JSON indexes.
- [x] Lock provider package checksums across selected platforms from origin
  registries or explicit filesystem and network mirror sources.
- [x] Store state in S3 object storage, initialize default and named
  workspaces, resolve `-backend-config` settings and AWS role credentials, and
  support S3 lock files, DynamoDB locks and checksum records, including dual
  locking when both options are configured.
- [x] Store state through HTTP REST endpoints with Basic authentication,
  configurable methods, optional lock and unlock operations, retries, custom
  CA certificates, and mTLS.
- [x] Store state in GCS objects with workspace mapping, generation-based lock
  objects, Google authentication, service-account impersonation, and encryption.
- [x] Store state in Azure Blob Storage with workspace mapping, blob leases,
  Azure authentication, access-key and endpoint lookup, and snapshots.
- [x] Store state in PostgreSQL with workspace mapping, configurable schema
  creation, and advisory locks shared with Terraform.
- [x] Store state in Consul KV with workspace mapping, session locks,
  compression, chunked state, and compare-and-set updates.
- [x] Store state in Kubernetes Secrets with workspace mapping, chunking,
  kubeconfig authentication, and Lease locks shared with Terraform.
- [x] Store state in OCI Object Storage with workspace mapping, encryption,
  OCI authentication, and conditional lock objects shared with Terraform.
- [x] Store state in Alibaba OSS with optional TableStore locks and checksums,
  workspace mapping, and Alibaba credential providers.
- [x] Store state in Tencent COS with workspace mapping, checksums, tag-based
  locking, and Tencent credential providers.
- [x] Share in-memory state and locks across backend instances in one process.
- [x] Store state in HCP Terraform workspaces using local execution, with
  workspace mappings, state locks, recovery, and migration.
- [x] Run HCP Terraform plans and applies remotely, including saved-plan
  bookmarks, configuration uploads, approval, and run output.
- [x] Support lock controls and Go-style lock durations for plan and apply.
- [x] Migrate state between local, S3, HTTP, GCS, and AzureRM backends with workspace-aware
  copying, interactive confirmation, and `-force-copy` for automation.
- [x] Discover AzureRM custom-cloud endpoints through `metadata_host` for
  authentication, storage, and Resource Manager requests.
- [x] Push validated state snapshots with lineage and serial safeguards, write
  remote state backups, and force-unlock S3, DynamoDB, HTTP, GCS, and AzureRM locks by
  lock ID.
- [x] Replace provider source addresses in local and remote state while
  preserving module paths and provider aliases, with state locking, backups,
  and interactive approval.
- Extend compatible state snapshots and local workspace operations.
- Expand module source transports, archive formats, credentials, and integrity
  verification.
- Expand local and remote state backends with locking and additional migration workflows.
- Expand state inspection, movement, import, and recovery workflows.

## CLI and ecosystem

- [x] Evaluate console expressions against current or planned state, including
  module instance scopes, alternate local state files, typed values, and piped
  or multiline interactive input.
- [x] Resolve module paths, launch-directory paths, and relative file functions
  consistently across planning, console evaluation, and `-chdir`.
- [x] Evaluate provider-defined functions from protocol v5 and v6 schemas,
  including the built-in Terraform encoding functions, module-local provider
  names, unknown values, and saved-plan application.

- [x] Export versioned function signatures and concise descriptions through
  `metadata functions -json`, including the `core::` names.

- [x] Read a named root output with `output -raw` as an unquoted string value.
- [x] Render Terraform-compatible JSON representations of state snapshots with
  root outputs, nested modules, resource values, identities, and sensitive-value masks.
- [x] Render saved-plan JSON with provider-backed planned values, deferred
  unknown and sensitive masks, data-source reads, provider names, and saved root outputs.
- [x] Inspect Terraform 1.17.3 saved-plan archives with `show`, including
  provider actions, nested configuration, and schema-aware sensitivity masks.
- [x] Create and apply Terraform-compatible archives for supported plans,
  including managed provider resources, modules, replacements, data reads,
  targeted operations, provider actions, resource identities, imports, check
  assertions and scoped provider data, provisioners, tainted-resource recovery,
  sensitive values, provider ephemeral resources, and ephemeral input variables
  supplied again at apply.
  Preserve the TypeScript format for additional plan features.
- [x] Carry configured backend settings through saved plans for local, HTTP, S3,
  GCS, AzureRM, PostgreSQL, Consul, Kubernetes, OCI, OSS, and COS state storage.
- [x] Exchange saved plans containing known, deferred, and check-scoped
  `terraform_remote_state` reads with Terraform.
- [x] Exchange regular and refresh-only saved plans with Terraform, preserving
  resource drift, deletions, sensitive values, and data snapshots.
- [x] Preserve provider resource identities through refresh, planning, apply,
  and schema upgrades, including typed identity imports and saved plans.
- [x] Preserve lifecycle, output, and variable condition results in portable
  saved plans, including deferred checks and indexed module instances.
- [x] Apply Terraform-generated saved plans for managed resources and data
  sources, including nested and indexed modules, provider private state,
  replacements, recorded outputs and drift, targeted plans, refresh-only snapshots,
  check-scoped data, lifecycle and output conditions, variable validations, dynamic
  blocks, replacement triggers, provider actions, provisioners, ID-based imports,
  same-type resource and module moves, and `terraform_data` store values.
- [x] Preserve typed module output collections and resolve partially known sets
  according to Terraform's value compatibility rules.
- [x] Normalize and deduplicate provider lock constraints in Terraform order.
- [x] Render state through installed provider schemas for `show`, with sensitive
  values redacted in the human-readable view.
- [x] Return Terraform's detailed plan exit codes for successful plans with and
  without changes.
- [x] Plan and apply refresh-only state updates for managed resources and root
  outputs, including saved plans, child modules, and the `refresh` command.
- [x] Emit versioned JSON UI events for `plan -json` and `apply -json`, including
  plan changes, import actions, summaries, output actions, final outputs, and diagnostics.
- [x] Mark and clear managed resource instance taint with the legacy CLI commands.
- [x] Show a selected resource instance in human and machine-readable formats,
  using installed provider schemas for typed values, attribute order, sensitivity,
  and JSON diagnostics.
- [x] Create and select a workspace with `workspace select -or-create`.
- [x] Initialize a new workspace from a state file with `workspace new -state`.
- [x] Render recursive module dependency graphs as Graphviz DOT or Mermaid,
  including indexed resource and data-source references.
- [x] Format native Terraform files with `fmt`, including recursive discovery,
  stdin, check status, and unified diffs.
- [x] Format Stack component and deployment HCL files with `stacks fmt`,
  including recursive discovery, stdin, check status, and unified diffs.
- [x] Lock providers declared in Stack component files across selected
  platforms, including JSON output and dependency checksums.
- [x] Initialize Stack source bundles with local, Git, HTTPS, and registry
  sources, including nested modules and provider platform locks.
- [x] Validate Stack components, inputs, dependencies, provider configurations,
  output types, and installed provider checksums with source-located diagnostics.
- [x] Manage hosted Stack configurations and deployments, including uploads,
  status views, plan approval, reruns, diagnostics, and artifact downloads.
- [x] Validate configuration syntax against installed module and provider
  schemas, run provider validation RPCs without resource reads, and emit
  versioned JSON diagnostics with source ranges and excerpts. Resolve constant
  module inputs from automatic values and repeated `-var` and `-var-file` options;
  discover and structurally validate HCL test files by default.
- [x] Run HCL and JSON tests with isolated state, dependency-aware parallel
  execution, alternate modules, and state keys. Evaluate assertions and expected
  failures, support provider mocks and targeted overrides, configure providers
  from prior run outputs, and honor per-run planning options. Emit JSON test
  events and clean up apply runs.
- [x] Plan and invoke provider actions directly and through resource lifecycle
  triggers, including indexed instances, conditions, failure handling, saved
  plans, and JSON events.
- [x] Limit concurrent planning and apply operations with `-parallelism`,
  respect dependency ordering, and serialize state writes after provider calls.
- [x] Query root list blocks with provider schemas, instance expansion, dependency
  planning, resource identities, generated configuration, JSON output, and
  opt-in validation.
- Add the remaining CLI workflows around the core commands.
- Complete machine-readable plan output, graph views, policy, testing, stack, query,
  and automation workflows.
- Maintain compatibility with the Terraform CLI 1.x configuration and provider
  ecosystem.
