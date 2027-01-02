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
- `schema/`: this distribution's own tables, as ordered steps that `upgrade`
  applies before upstream's sequence. Not upstream's instance commands: a
  release's sequence resumes after the last step a database has attempted, so
  a step added to a release already applied never runs, and an earlier image
  refuses a database whose last step it does not know. Each step is recorded
  once, where no cursor reads it, so a rollback is the earlier image alone. A
  released step never changes. `schema-upgrade-test.mjs` upgrades a database
  that an earlier release made.
- `closed-auth/`: a global guard that refuses upstream's own sign-in and
  account operations and every tokenless endpoint not on its allowlist.
  Its test pins the allowlist and the set of files that mark handlers as
  tokenless.
- `booking-events/`: `POST /internal/avora/v1/events`, one CloudEvent per
  request (structured mode, at most 64 KiB), from the services listed in
  `AVORA_EVENT_PRODUCERS`.
  - **Caller:** a service account of a `fixed` binding in
    `AVORA_TENANT_BINDINGS`: both of the identity provider's marks name its
    client, the audience is the one people use, and the token carries no
    `act` claim (a delegated token is refused). Never a person. The event's
    tenant must be the binding's.
  - **Events:** types under `AVORA_BOOKING_EVENT_TYPE_PREFIX`, for example
    `com.example.booking.booking.`. It is required once a producer is
    listed, has no default, and a malformed value stops the server at boot.
    A booking event carries references only.
  - **Detail:** the consumer reads the booking's contact and sales summary
    with this server's own client-credentials token, per tenant, from
    `AVORA_BOOKING_VIEW_CLIENTS` (JSON: `tenant_id`, `view_url`, `token_url`,
    `client_id`, `client_secret_file`, `admin_hosts`). Each secret file must
    exist, be readable and not be empty at boot, or the server does not
    start; it is read again on every token renewal, and its value is never
    logged. A tenant without an entry is answered 422
    `no_view_credentials_for_tenant`, and a 403 from the view 422
    `view_forbidden`: neither is retried. Every URL is https (http only on
    loopback) and carries no credentials. With
    `AVORA_BOOKING_VIEW_ALLOW_CLUSTER_HTTP=true`, `view_url` and
    `lead_view_url` may also be plain http to a Kubernetes Service name
    (`<service>.<namespace>.svc[.cluster.local]`), for a booking service
    reached inside the cluster only; `token_url`, where the client secret
    goes, stays https. Any value other than `true` or `false` stops boot.
  - **Writes,** in the tenant's workspace:
    - the person, matched by email and never overwritten;
    - the opportunity, whose id is a UUIDv5 of the booking reference, so a
      repeated event lands on the same record;
    - amount, close date and point of contact only at creation or while
      still empty;
    - the stage from the booking's current status (so a late or repeated
      event cannot move it back), only on an event that changes the status
      (not a reschedule or a completion), and only when it differs from the
      stage booking derived last time (recorded in each note), so a
      person's manual stage is overwritten only by a real status change;
      when the workspace has that option. If it does not, the note says so
      and the stage is set by the next such event, or by provisioning
      (below), once the option exists and nobody has moved the opportunity;
    - one note per event, every value on one line with markdown escaped.
      Invisible characters (controls, bidirectional and zero-width) are
      stripped there and from the customer's name; bare URLs are not
      turned into links. An admin link is kept only on an allowed host with
      no credentials. No analytics session id is stored;
    - when a lead is closed and its view says how (`closing`), what staff
      wrote, as a note of its own ("Closing note"). Its id comes from the lead
      and the time of the closing, so a closing sent again makes no second
      note and a later closing makes its own. The text is quoted line by line:
      its line breaks stay, and no line of it can pass for one of the data
      lines above. It is written on a trashed opportunity too, and on its
      contact then, where somebody sees it. A closing more than 24 hours old
      gets only this note and the mark below;
    - `doNotContact` on the opportunity's contact (and on the lead's own
      customer, when people made somebody else the contact), when the closing
      says the customer asked for it; the closing note says so. It is only ever
      set here, once per closing: a person clears it.
  - **A partner's request** is taken for the tenants in
    `AVORA_PARTNER_REQUEST_TENANTS` (comma-separated; empty: none, and its
    events get 202). It is told by `lead.partner_requested`, by
    `partner_request` in a lead's event or view, by the view's kind, or by
    `customer` in a booking's view: the partner company, by its CRM
    reference. The opportunity goes on that company, found by id only; if it
    is gone, the note says so and no company is made. It waits in
    `MANUAL_REVIEW`, and a decline closes it as lost. The person moved is not
    the customer: who they are is dropped before anything is written, so no
    contact is made of them. That it is a partner's is stored in the
    opportunity's field `partnerRequest`, added with the first request, and
    later events go by it whatever they or people's own edits say. A request
    the booking service cannot show yet gets 503.
  - **Known limit:** two events of one booking processed at the same time
    read the booking's view separately, so the later write may carry the
    earlier view. The next status change corrects it.
  - An opportunity a person deleted is left alone, apart from closing notes.
  - **One move, one opportunity:** a customer who changes the date gets a new
    lead, and the event then names the first one (`data.opportunity_lead`).
    All of them write to the first lead's opportunity, for the tenants of
    `commercial-state/`; for others the field is not read. Opportunities made
    before are not merged: one that a later lead already had stays as it is,
    for people to close.
    - `data.opportunity_open: true` on a closing, or on a booking cancelled,
      dropped or not shown up for: something else of the move is open, and it is
      not closed or lost. A note says so. A move that was won, or waited
      for review, by the booking that ended shows what its other booking is;
      with none it is open again, in the stage before that booking or in
      `PRICE_SEEN`. A stage that a person set since stays.
    - An older event of a booking that has ended leaves the stage to the event
      of its end.
    - A later lead whose first opportunity is in the trash gets its own. When
      people gave the sale up (`LOST`) and the customer goes on with a later
      lead after that, it is opened again (not by an event from before the
      record was last changed); claims, restrictions and the pause stay.
    - Date, name and amount follow the newest lead while they still are what
      an event wrote, as its notes tell. What a person changed stays, and so
      does an amount from before the notes told the price.
    - A move that is won, or whose booking waits for review, keeps its stage
      when the customer looks at an agreement again.
  - **Answers:** 200 written, 202 an event it does not act on, 400
    malformed, 401 or 403 the caller, 404 no workspace for the tenant, 413
    too large, 422 final (with a code), 503 try again.
- `commercial-state/`: what is known of a sale beside its stage: what the
  customer means (`intent`), whether anything is waiting for an answer
  (`resolution`), how they may be contacted (`contact_restriction`), who has
  taken the customer on (`ownership`) and the task a promise became
  (`promise_ref`). Each stands on its own; a lead can be open and resolved.
  Two core tables hold it: the state, and the append-only history it is
  derived from. Neither holds a customer's words: an observation is a code,
  the reference of its source, and where in it the phrase is. A hash sent
  along is not kept: an answer of one word can be guessed from it.
  - **Off** unless the tenant is in `AVORA_COMMERCIAL_STATE_TENANTS`
    (comma-separated UUIDs; anything else stops boot). Off, every route
    answers 404 `not_enabled`.
  - **People,** with their own token and their role's rights to
    opportunities; never an API key: `GET commercial-history`, `POST claim`,
    `POST release`, `POST corrections`. Who may not read people gets
    `do_not_contact: null` and a digest made without it.
  - **The digest** covers every decision input, also those people change
    without this module knowing: the stage, the owner, the trash and the
    contact's `doNotContact` (null when there is no contact to ask). A
    decision made on another digest is stale. So is one on another version:
    each batch that records something new, each claim and each release raises
    it by one.
  - **Order of arrival decides nothing.** The state is derived from the whole
    history by when things happened, so a late event cannot undo a newer
    decision. At the same moment a person outranks an observation, and
    observations that contradict each other leave the intent `unknown` and
    the resolution `awaiting_us`. Contact restrictions add up, and only a
    person lifts one, by its name or by taking back the change that set it: a
    correction never replaces the list. They lift only what was recorded
    before they decided, and a service that supersedes an observation lifts
    none. A lead opened again clears the intent and the resolution, not the
    restrictions or the claim. A time ahead of this server's counts as now.
  - **Once:** an observation is known by its source, the
    extractor's revision, the tool and the span. Sent again it is
    `duplicate`; with another meaning, or for another opportunity,
    `conflict`, and the first stands.
  - **A claim** is one conditional update. The others get 409
    `claimed_by_other` with the holder. Somebody else's claim is released only
    by naming its holder (`held_by`), and the history says who did it.
  - **Erasure:** it goes with the opportunity and with the workspace, whether
    the feature is on or off. The id of an erased opportunity is kept, with
    the workspace, so that nothing which arrives late starts it over: no
    message is approved for it again, also when its record is made anew. A
    daily job erases what was missed, a state still without a record after a
    week, and what is left of a deleted workspace.
- `sales-decisions/`: which group of an experiment a sale is in, and whether
  a sales message may go to its customer now, each with its reason on record.
  On for the tenants of `commercial-state/`.
  - **Services** call `/internal/avora/v1/sales/`, each with its own service
    account (as in `booking-events/`) and each route with a client list of its
    own: `GET state` (`AVORA_COMMERCIAL_STATE_READERS`), `POST observations`
    (`AVORA_COMMERCIAL_STATE_WRITERS`), `PUT promise`
    (`AVORA_SALES_PROMISE_CLIENTS`), `POST assignments`
    (`AVORA_SALES_ASSIGNMENT_CLIENTS`), `POST decisions`
    (`AVORA_SALES_DECISION_CLIENTS`) and `POST decisions/{id}/outcome`
    (`AVORA_SALES_OUTCOME_CLIENTS`).
  - **By lead:** a sale is named by its lead, whose opportunity id follows
    from the reference, so it can be asked about before its own event arrives.
    One that was erased is answered `erased`, and nothing is written of it.
  - **Nothing is sent by default.** `AVORA_SALES_SENDING` lists
    `<tenant>/<kind>` for each channel that may send; without its entry every
    decision is `SUPPRESS kill_switch`. It is no answer for good: a sender may
    ask again later under a new key.
  - **Assignment:** one per sale and experiment, drawn from the lead and the
    experiment, and never changed. `probability` is that of treatment in
    either group. None is made while nobody is enrolled (`not_enrolling`), once
    a message of that kind may have gone (`already_contacted`), or for the
    control group of another enrolling experiment on that kind
    (`control_elsewhere`), which never gets that kind's treatment.
  - **Experiments** are made with the command `avora:sales-experiment`:
    `define` adds a version that enrols nobody, `enrol` and `pause` switch one.
    The newest version is the one in use. A version is otherwise fixed: the
    database refuses a change, and a sale keeps the version it was drawn under.
    Every version of one is about the same kind of message.
  - **A decision** is made by the rules in `dispatch-policy.util.ts`, in their
    order, under the lock of the state row, which a claim takes too: either
    the claim stops the message, or the claim's answer names the message
    (`messages_in_flight`). The same key gets the same answer. A `SEND` holds
    for two minutes; after that, or after another outcome, the sender asks
    again under a new key.
  - **Answers to our messages** arrive through `booking-events/`, passed on by
    the booking service. Off unless `AVORA_MESSAGE_EVENT_TYPE_PREFIX` names
    their type namespace. An answer matched to one lead pauses every
    automated sales message (`reply_unsettled`) until a person settles it
    after it was recorded: by setting the resolution, adding or removing
    `no_automated`, adding `no_contact`, or taking the answer back. Nothing
    that is observed lifts the pause, nor the customer opening the offer
    again. One that may be an opt-out needs a person (`needs_person`), who
    settles it in the same ways but by the resolution; an opt-out sets
    `no_automated`. An answer
    that could belong to several sales only sets `needs_person` on each; one
    that belongs to none known changes nothing.
- `provisioning/`: `PUT /internal/avora/v1/tenants/{tenant_id}`, the only
  way a workspace is created. It is idempotent per tenant, requires an
  `Idempotency-Key`, and is authenticated by a static token read from the
  file named in `AVORA_PROVISIONING_TOKEN_FILE` (a secret mounted as a
  file), compared in constant time. Without that file the endpoint refuses
  everything.

  Every `PUT` for an active workspace also adds the company and person fields
  the sales service writes, where the workspace lacks them
  (`provisioning/sales-fields.service.ts`: sales status, source, last
  contacted, do not contact and the rest). A field that is there is left as people have it,
  apart from select values it lacks; one of another type is reported in the
  log and never changed.

  For an active workspace whose tenant has an entry in
  `AVORA_BOOKING_VIEW_CLIENTS`, every `PUT` also adds the booking stages the
  workspace lacks and repairs opportunities written without theirs
  (`booking-events/booking-pipeline.service.ts`), and logs the counts. Other
  tenants keep the standard pipeline. Add the entry first, then provision (or
  provision again).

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
