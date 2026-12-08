# Features

Every upstream feature is listed here as **kept**, **disabled** or
**removed**. For each one not kept, the last column says what handles that
capability instead. Disabling is preferred to deleting: a disabled feature's
code stays in the tree, and its entry points (navigation, settings, API
routes, background jobs) are closed so the API refuses it.

Status as of this distribution's first release on the v2.37 line. Entries
marked *to decide* are not settled yet.

## Kept

| Feature | Notes |
|---|---|
| CRM core: people, companies, opportunities, notes, timeline | |
| Custom objects and fields, views, filters, sorting | |
| Import and export | |
| REST and GraphQL APIs, API keys, webhooks | The integration surface for other services |
| Apps and logic functions | Installed apps and their logic functions keep working. **Their HTTP routes stay public as upstream ships them**: an app's route that does not require a token is served without one, so an admin who installs or publishes such an app exposes that route to anyone. *To decide*: keep this, or require a token on every app route |
| Roles, object and field permissions | Row-level permissions are not included (see Removed) |

## Disabled

| Feature | How | Handled instead by |
|---|---|---|
| Workflows and automation | Workflow modules, workflow API and webhook routes, the worker's workflow queue and the five workflow scheduled jobs are unwired; the record APIs refuse workflow objects; new workspaces get no sample workflows and no workflows navigation folder | A separate automation service |
| AI chat, agents and the built-in MCP servers | Credit-gated in this distribution, so unavailable; not yet unwired | A separate agent service and our own MCP endpoints |
| Upstream sign-in and accounts: password sign-in, sign-up and reset, the account lookup, login tokens, one-time codes, token renewal, session cookies and upstream access tokens | The resolver operations and REST routes are refused (a global guard; GraphQL answers "is not available in this distribution", REST 404); only bearer tokens from a bound OIDC provider, API keys and application tokens authenticate | The central identity provider (OIDC bearer tokens) |
| Google and Microsoft sign-in, and their mail and calendar connection flows | Routes refused by the same guard; configuration off by default | The central identity provider |
| Two-factor authentication | All operations refused | The central identity provider |
| Impersonation | All operations refused | None in the application |
| The upstream OAuth server, client registration and discovery documents | Token, registration, discovery and well-known routes refused | The central identity provider |
| Creating, activating and deleting workspaces by people; the public workspace query | Operations refused | Workspaces are created only through the internal provisioning endpoint (`PUT /internal/avora/v1/tenants/{tenant_id}`), one per tenant |
| Suspending and reactivating workspaces through billing | Billing is removed; a suspended workspace also refuses API keys and application tokens, which upstream lets through | The tenant lifecycle, through `POST /internal/avora/v1/tenants/{tenant_id}/suspend` and `/resume` (upstream's `SUSPENDED` state; data is kept) |
| Automatic deletion of suspended workspaces and of workspaces still being created (`CleanSuspendedWorkspaces`, `CleanOnboardingWorkspaces`, their manual commands) | Not registered by `cron:register:all`, which removes any earlier schedule; no worker processor; the `WORKSPACE_INACTIVE_DAYS_BEFORE_*` variables have no effect | Deletion only by the approved offboarding call; suspension is always reversible |
| Minting application tokens on a person's behalf (`generateApplicationToken`, `renewApplicationToken`) and the front-component query that hands one out | Operations refused: these tokens carry the person's identity and renew themselves, so they would outlive the person's access at the identity provider. This also closes app development against this server with the SDK's dev mode. Logic functions still receive short-lived tokens from the server | Apps developed against a development instance |
| The client configuration endpoint, mail-provider webhooks, unsubscribe links, app-registration claims and the marketplace's public catalogue | Routes refused | Not needed without the web client and mail sync |
| Getting-started and marketplace catalogue | The marketplace's public catalogue is refused (see above); *to do*: the signed-in catalogue and getting-started are not yet closed | |
| Mail and calendar sync with Google and Microsoft | Not offered: configuration (all four mail and calendar providers off by default); *to do*: entry points not yet closed | The central mail service. The CRM links to mail threads by reference and shows them from that service; it keeps no copy of mail |

## Removed

| Feature | Reason | Handled instead by |
|---|---|---|
| Billing, plans, credits, usage-based charges | Commercial in upstream | Central billing; seats are counted from the identity provider |
| Workspace cap without a licence key | Licence enforcement | No cap |
| Per-workspace SSO (SAML/OIDC configured in the app) | Commercial in upstream | The central identity provider (OIDC bearer tokens for every workspace) |
| Custom domains and hostname management | Commercial in upstream | The hosting edge |
| Row-level permissions and record sharing | Commercial in upstream | Planned as an adapter over the identity provider's roles and groups |
| Audit and event-log viewer | Commercial in upstream | A central audit log |
| Sending mail from workspace domains | Commercial access check | A central mail service |
| Signing-key rotation job | Commercial in upstream | Keys are still created and verified; rotation is a later task |

## Known gaps

Open-source parts that remain but lost their scheduled jobs, which were
commercial in upstream and are not distributed here:

| Gap | Effect | Until it is replaced |
|---|---|---|
| Automatic signing-key rotation | Access-token signing keys are created and verified as before, but nothing rotates them: the open-source rotation routine remains, only its schedule was commercial | Revoke keys from the admin panel when needed; a scheduled job over the existing routine is a follow-up |
| Event-log cleanup | Workspace event logs are written as before but not pruned on a schedule | Prune by retention outside the application |

## To decide

| Feature | Question |
|---|---|
| Tasks | Keep, or defer to a separate task service |
| Attachments | Keep, or defer to a separate file service |
| Dashboards | Keep, or defer to a separate reporting service |
