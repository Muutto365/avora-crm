# Code written for this distribution

Upstream ships some features under a commercial licence. Those files are not
part of this repository (see `UPSTREAM` at the repository root). The code
here takes their place where open-source code still depends on them.

Rules every file here follows:

- It is written only from how the open-source code uses the missing piece,
  never from the missing files.
- It refuses by default. A placeholder service declares exactly the members
  its callers use, with no index signatures: each answers with what grants
  nothing or raises `RemovedFeatureError`, and a new caller of an undeclared
  member fails to compile. `removed-features/__tests__` pins the member list
  and every answer.
- It is listed, with its behaviour, in the pull request that added it.

Directories:

- `removed-features/`: billing, licence, hostname and mail-domain
  placeholders, provided globally by `RemovedFeaturesModule`.
- `row-level-permission/`: see its README.
- `sso/`: a read-only mapping of the existing identity-provider table.
- `usage/`: the usage categories the usage-limit code refers to.
- `auth/`: the available-workspaces types the sign-in screens query.
- `identity/`: sign-in by bearer access tokens from the platform's OIDC
  identity provider. A token from a bound issuer is verified locally against
  the issuer's published keys (signature, issuer, audience, client, token
  type, expiry, verified email), mapped to a tenant through the bindings in
  `AVORA_TENANT_BINDINGS`, and to a user through `core.avoraIdentityBinding`
  (issuer and subject, never email). The tenant's workspace must already
  exist; the person's client role decides their role in it on every request,
  and no role grants nothing.
