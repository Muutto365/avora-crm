# Code written for this distribution

Upstream ships some features under a commercial licence. Those files are not
part of this repository (see `UPSTREAM` at the repository root). The code
here takes their place where open-source code still depends on them.

Rules every file here follows:

- It is written only from how the open-source code uses the missing piece,
  never from the missing files.
- It refuses by default. A placeholder service answers the few questions its
  callers ask with the answer that grants nothing, and any other call raises
  `RemovedFeatureError` (`removed-features/fail-closed.util.ts`).
- It is listed, with its behaviour, in the pull request that added it.

Directories:

- `removed-features/`: billing, licence, hostname and mail-domain
  placeholders, provided globally by `RemovedFeaturesModule`.
- `row-level-permission/`: see its README.
- `sso/`: a read-only mapping of the existing identity-provider table.
- `usage/`: the usage categories the usage-limit code refers to.
- `auth/`: the available-workspaces types the sign-in screens query.
