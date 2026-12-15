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
- `closed-auth/`: a global guard that refuses upstream's own sign-in and
  account operations and every tokenless endpoint not on its allowlist.
  Its test pins the allowlist and the set of files that mark handlers as
  tokenless.
- `booking-events/`: `POST /internal/avora/v1/events`, one CloudEvent per
  request (structured mode), from the services listed in
  `AVORA_EVENT_PRODUCERS`. The caller is a service account of a `fixed`
  binding in `AVORA_TENANT_BINDINGS` (both of the identity provider's marks
  naming its client, audience as for people), never a person, and the
  event's tenant must be the binding's. A booking event carries references
  only; the consumer then reads the booking's contact and sales summary from
  `AVORA_BOOKING_VIEW_URL` with this server's own client-credentials token
  (`AVORA_SERVICE_TOKEN_URL`, `AVORA_SERVICE_CLIENT_ID`, and the secret in
  the file named by `AVORA_SERVICE_CLIENT_SECRET_FILE`). It writes, in the
  tenant's workspace: the person (matched by email, never overwritten), the
  opportunity (its id is a UUIDv5 of the booking reference, so a repeated
  event lands on the same record), a stage when the workspace has that
  option, and one note per event on the opportunity's timeline. An
  opportunity a person deleted is left alone. Answers: 200 written, 202 an
  event it does not act on, 400 malformed, 401 or 403 the caller, 404 no
  workspace for the tenant, 422 the booking cannot be read, 503 try again.
- `provisioning/`: `PUT /internal/avora/v1/tenants/{tenant_id}`, the only
  way a workspace is created. It is idempotent per tenant, requires an
  `Idempotency-Key`, and is authenticated by a static token read from the
  file named in `AVORA_PROVISIONING_TOKEN_FILE` (a secret mounted as a
  file), compared in constant time. Without that file the endpoint refuses
  everything.

  `POST /internal/avora/v1/tenants/{tenant_id}/suspend` and `/resume` sit
  behind the same token, tenant id and `Idempotency-Key` checks, take an
  empty body (any key is 400 `invalid_input`) and answer 200
  `{tenant_id, workspace_id, status}`; an unknown tenant is 404
  `not_found`. A 409 carries a code in `message`, as the other errors do:
  `busy` (another call for the same tenant holds it; retry), `deleted`
  (the workspace was deleted), `not_provisioned` (its provisioning has
  not finished, so there is nothing to suspend or resume) or, on suspend
  only, `protected`: the tenant is one a `fixed` binding in
  `AVORA_TENANT_BINDINGS` pins, the operator's own, and is never suspended
  through this endpoint (not retried; a person looks at it). Resume and
  `PUT` still work for it. They set upstream's own workspace state, `activationStatus`
  `SUSPENDED` and back to `ACTIVE`, through upstream's suspend and
  reactivate operations; no column is added. Suspending a suspended
  workspace, or resuming an active one, answers its current state. A
  workspace whose provisioning has not finished (`not_provisioned`), or that
  was deleted (`deleted`), is neither suspended nor resumed; a concurrent
  call for the same tenant is `busy`. `PUT` answers the same `busy` and
  `deleted`. `PUT` on a suspended workspace applies the display
  name only and leaves it suspended: only resume lifts a suspension.

  A suspended workspace refuses everyone. A person is refused at sign-in
  (`identity/`, 403 "Tenant is suspended") before anything is written; every
  other token (API keys, application tokens) is refused where every request
  is authenticated, `AccessTokenService.validateTokenByRequest`
  (`identity/suspended-workspace.util.ts`), also 403. Upstream lets these
  through so that people can reach billing; here there is none. Public
  routes of installed apps already refuse a suspended workspace upstream.

  Suspension never deletes data. Upstream deletes in the background: one
  scheduled job soft-deletes a suspended workspace after
  `WORKSPACE_INACTIVE_DAYS_BEFORE_SOFT_DELETION` days and destroys it after
  `WORKSPACE_INACTIVE_DAYS_BEFORE_DELETION`, and another deletes workspaces
  still being created after seven days (which would catch a workspace whose
  activation was interrupted and not yet repeated, and leave its tenant
  unprovisionable). Neither runs here, whatever those variables say:
  `cron:register:all` does not register them and removes any schedule an
  earlier registration left, the worker provides no processor for them, and
  their manual commands are not wired (`removed-features/retired-cron-jobs.ts`,
  pinned by its test). People cannot delete or activate a workspace
  (`closed-auth/`). So no scheduled or people-facing operation deletes a
  workspace; deletion belongs to the approved offboarding call (`DELETE`,
  not built yet). What remains is operator-only: `workspace:destroy` run in
  the server's container, and upstream's removal of a workspace together
  with its last remaining member.
