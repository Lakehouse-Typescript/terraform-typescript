# OpenPGP.js distribution

The build expands the upstream Node bundle snapshot to
`dist/vendor/openpgpjs/openpgp.mjs`. The bundle is loaded when provider
signatures need verification and can be replaced independently. The compressed
snapshot is kept in the source checkout and the published package includes the
expanded bundle.

The source archive is the upstream `v6.3.3` release at commit
`804cf464668fa088e20f7d3fe4501e39aa4cd4e1`. It contains the upstream build
instructions and lockfile. `dependency-sources` contains the packages included
in the bundle, downloaded using the integrity values in that lockfile. Their
licenses are collected in `LICENSE-bundled-libraries.txt`. The OpenPGP.js
license texts are included alongside them.

To update OpenPGP.js, compress the release's `dist/node/openpgp.min.mjs` as
`openpgp.min.mjs.gz` and refresh the release archive, bundled dependency sources,
licenses and `manifest.json`. The build checks the recorded hashes before
expanding the bundle and removes its source map reference. Review the API used
in `src/providers/openpgp-types.d.ts` with each update.
