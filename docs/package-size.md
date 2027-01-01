# Package size

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

The published package includes the compiled CLI and the dependencies used by
its core workflows. Cloud backend SDKs are installed alongside the project
when those backends are used. See [State backend SDKs](backend-sdks.md) for the
install commands.

The provider signature verifier loads a compact OpenPGP.js Node bundle on
demand. Its source and license records are included in the package under
`third_party/openpgpjs`. Published packages omit generated source maps, which
remain available in local builds.

On Linux, a fresh production install measured about 37 MiB of `node_modules`.
The packed archive measured about 2.7 MiB. Sizes vary with the platform and
resolved dependencies. A source checkout uses `npm ci` to install the SDKs and
tools needed to develop and typecheck every backend. A fresh development install
with lifecycle scripts skipped measured about 329 MiB on Linux.
