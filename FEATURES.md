# Terraform TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](docs/usage.md)

## Plan infrastructure

- Read HCL configurations and validate the project with `terraform validate`.
- Review a plan and apply it locally using the built-in `terraform_data` resource.

## Install modules and providers

- Initialize nested modules from local directories, registries, Git or HTTP sources.
- Resolve provider constraints across modules and install packages from origin registries or filesystem and network mirrors.

## Manage state

- Save state locally or load the SDK for the cloud backend your project uses.
- Bound the wait for a local state lock with a timeout or an abort signal.

[Quick start](README.md#quick-start) · [Command line](docs/cli.md) · [Modules and providers](docs/providers.md) · [State backends](docs/backend-sdks.md) · [Bound a local state lock wait](docs/usage.md#bound-a-local-state-lock-wait)
