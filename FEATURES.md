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
| Apps and logic functions | Installed apps and their logic functions keep working |
| Roles, object and field permissions | Row-level permissions are not included (see Removed) |

## Interface analytics

The web client reports page views to the organisation's interface analytics
ingest, the same contract its other product interfaces use:
- page views and a per-load session start;
- routes as templates (`/object/:objectNameSingular/:objectRecordId`), never
  ids, names or other values;
- no session id and nothing stored on the device (the ingest derives the
  session);
- no third-party calls.

It is off unless the server sets `INTERFACE_ANALYTICS_URL` (the ingest's
base address) and optionally `INTERFACE_ANALYTICS_SITE_ENV`. The ingest must
accept the CRM's origin. Upstream's own product-analytics calls are removed.

## Disabled

| Feature | How | Handled instead by |
|---|---|---|
| Workflows and automation | Workflow modules, workflow API and webhook routes, the worker's workflow queue and the five workflow scheduled jobs are unwired; the record APIs refuse workflow objects; new workspaces get no sample workflows and no workflows navigation folder | A separate automation service |
| AI chat, agents and the built-in MCP servers | Credit-gated in this distribution, so unavailable; not yet unwired | A separate agent service and our own MCP endpoints |
| Google and Microsoft sign-in | Configuration (off by default) | The central identity provider |
| Getting-started and marketplace catalogue | *to do*: not yet closed | |

## Removed

| Feature | Reason | Handled instead by |
|---|---|---|
| Billing, plans, credits, usage-based charges | Commercial in upstream | Central billing; seats are counted from the identity provider |
| Workspace cap without a licence key | Licence enforcement | No cap |
| Per-workspace SSO (SAML/OIDC configured in the app) | Commercial in upstream | The central identity provider (single sign-on for every workspace, coming next) |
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
| Mail and calendar sync with Google and Microsoft | Keep, or defer to a separate mail and calendar service |
| Attachments | Keep, or defer to a separate file service |
| Dashboards | Keep, or defer to a separate reporting service |
