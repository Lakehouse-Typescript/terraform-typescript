# Module and provider installation

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

The `init` command installs nested local, registry, Git, and HTTP-distributed modules
recursively, records the installed module tree in `.terraform/modules/modules.json`, and
gathers provider requirements from the loaded module tree.

Provider initialization resolves provider version constraints across every matching
installation method and selects the newest compatible package. It supports direct origin
registries, packed and unpacked filesystem mirrors, HTTPS network mirrors, and
Terraform's implied local mirror directories, with provider include and exclude
patterns. Origin registry archives are verified against registry checksums and signed
checksum manifests when supplied. Mirror hashes and provider lockfile checksums are
verified before installation.

Provider and private module registry credentials can come from CLI `credentials` blocks,
`credentials.tfrc.json`, host-specific `TF_TOKEN_*` environment variables, or a
configured credentials helper. Authorization is applied to registry metadata requests
and host-matched HTTPS module sources. Initialization installs the current platform
package under `.terraform/providers` and records provider versions and checksums in
`.terraform.lock.hcl`. The `-upgrade` and `-lockfile=readonly` options control provider
selection and lockfile updates.

Use `terraform login [hostname]` to save an API token for a Terraform service. The
default host is `app.terraform.io`. Login supports the service's OAuth
authorization-code flow and the HCP token page. Tokens are saved in
`credentials.tfrc.json` or the configured credentials helper. Use
`terraform logout [hostname]` to remove the locally stored token.

The `providers mirror` command creates packed packages for one or more platforms and
merges their indexes with packages already in the target directory, so the directory can
serve as a filesystem or network mirror.

The `providers lock` command adds verified package hashes to `.terraform.lock.hcl` for
each selected platform. It keeps existing provider versions and retains lock entries for
providers outside the requested set.

The `providers schema -json` command launches providers required by the current
configuration and its child modules, then returns their schemas in Terraform's
machine-readable format. It reads provider versions from `.terraform.lock.hcl` and
resolves installed binaries from the project provider directory, the configured plugin
cache, or the standard local plugin directory. Protocol v5 and v6 providers share the
same schema output. Installed providers can also participate in root module `plan`,
`apply`, and `destroy` operations. Provider-produced resource state and root outputs are
saved to the active local workspace snapshot.

The provider protocol definitions are included from the Terraform 1.17.3 release, with
their Mozilla Public License notice in `proto/LICENSE`.

## Provider-defined functions

Declare a provider in `required_providers` to use its functions in expressions. For
example, the built-in Terraform provider can encode a value as HCL.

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

Installed providers can expose functions through their protocol schemas. Functions
support typed and variadic arguments, unknown values, sensitivity, module-local provider
names, and saved-plan evaluation.
