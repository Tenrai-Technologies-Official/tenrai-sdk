# minimatch backport

TypeDoc uses the vendored minimatch 10.2.6 tarball with the expansion cap backported from 11.0.1. The original version and API are retained. The published SDK has no runtime dependency on this tarball.

The patch and artifact checksums are in `security.patch` and `upstream.json`. See the [upstream advisory](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249).
