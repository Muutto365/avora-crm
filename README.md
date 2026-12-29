# Avora CRM

Avora CRM is a customer relationship manager for companies, people and deals,
with an API and webhooks for integration. It is a modified version of
[Twenty](https://github.com/twentyhq/twenty) (built on Twenty, release line
v2.37).

This project is not affiliated with or endorsed by Twenty.com, PBC. "Twenty" is
a trademark of Twenty.com, PBC.

## What differs from upstream

- **No commercial-licence code.** Files that upstream licenses under its
  commercial licence are not in this repository, in any commit. Where open-source
  code depended on them, small placeholders refuse the removed feature. `UPSTREAM`
  records the upstream release, how it was imported and what was removed; CI
  fails if a commercial-licence marker appears.
- **Features kept, disabled and removed** are listed in [FEATURES.md](FEATURES.md),
  with the reason for each.
- **Release line.** This fork stays on upstream's v2.37 line and backports security
  fixes.

## Booking events

The server can receive a booking system's CloudEvents and keep an opportunity,
its contact and timeline notes for each booking
(`packages/twenty-server/src/engine/avora/booking-events/`).

- **Stage marker.** Each note the receiver writes for a status-changing event
  ends with a `Booking stage set: <STAGE>` line, or, when the workspace has no
  such option, `Booking stage not available: <STAGE>, kept <STAGE>`. Before
  moving an opportunity's stage, the receiver reads the newest 50 notes on
  that opportunity and takes the first such line as the stage it derived last
  time; it moves the stage only when the booking's stage differs from it, or
  when that stage was not available then and the opportunity is still where it
  was kept. `Booking stage: <STAGE>` (the older form) counts as set. A person
  can write any of these to keep their stage until the booking's status really
  changes.
- **Stages.** Bookings and leads use five stages the standard pipeline lacks:
  `PRICE_SEEN` (an open lead: the customer saw the price in the agreement and
  neither saved the quote nor booked), `QUOTE_SENT` (a saved quote),
  `MANUAL_REVIEW`, `FOLLOW_UP` and `LOST`. Provisioning a
  tenant that has an entry in `AVORA_BOOKING_VIEW_CLIENTS` adds the missing
  ones after the existing options and changes no existing option. It then sets
  the stage of opportunities that were written while it was not available and
  that nobody has moved since, and moves open leads written in `QUOTE_SENT`,
  before `PRICE_SEEN` existed, to `PRICE_SEEN` on the same terms. Both run on
  every provisioning call and change nothing when there is nothing to do; an
  option a person removed comes back. A step between `PRICE_SEEN` and
  `QUOTE_SENT` never overrides a stage a person chose.
- **Leads.** With `AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX` set and a tenant's
  `lead_view_url` configured, a lead event (a customer who opened or saved an
  agreement before booking) becomes an opportunity in the `PRICE_SEEN` stage
  (`QUOTE_SENT` for a saved quote), with an id derived from the lead's
  reference. Its note says whether the customer allowed marketing, as the
  booking service reports it; a lead by itself is never consent. A booking that converted from a
  lead names it in its view, and its events then write to that same
  opportunity, so a lead and its booking stay one record. Only the view
  links a booking to a lead: a lead named in the event is a cross-check, and
  an event whose lead differs from the view's is refused. A booking that
  already had an opportunity of its own keeps it, and its lead's events go
  there. If a person trashed the lead's opportunity, the booking gets an
  opportunity of its own instead. Without the prefix, lead events are
  acknowledged and dropped, except a closed lead, which answers 503: the booking
  service takes a delivered closing for written. The lead and booking prefixes
  must not overlap.
- **Business removal requests.** A lead event of type `b2b_requested` (a
  business asked for an inspection before any booking) becomes an
  opportunity named by the company, in the FOLLOW_UP stage (LOST once the
  request is declined or cancelled), and one follow-up task, "Contact
  business customer / arrange inspection", with the company, contact, price
  range and requested inspection. The task's id is derived from the lead, so
  a replay never makes a second one, even after it is done or trashed; a
  trashed opportunity gets no task. The contact and the opportunity are
  linked to the business's company record: the one with its business ID
  (where the workspace has a `businessId` field), else one of the same name
  (in any case) without another business ID, which is then given this one,
  else a new one. A link a person made is kept, and a company in the trash
  is neither restored nor made again. Provisioning a tenant links the
  requests written before this, from the company their task names.
- **Records people deleted** are left alone. An opportunity in the trash gets
  no updates, notes or contact. A contact in the trash is never restored; the
  opportunity is then written without a point of contact.

### Known limits

- **Stale views.** The stage comes from the booking's status as the view
  reports it when an event is processed. Two events processed at the same
  time can both read a view from before the other's change; the later write
  wins until the next status change.
- **Reopened leads.** A lead whose booking died is open again when the
  customer reopens the agreement, and its next event moves the opportunity
  from the stage the dead booking left (FOLLOW_UP or LOST) back to
  PRICE_SEEN, even if a person had kept it there on purpose.
- **Closed leads.** A lead event of type `closed` with `data.outcome` `lost`
  moves the opportunity to `LOST`, unless it is already won (`CUSTOMER`), and
  its note records the stage before (`Stage before closing: <STAGE>`). With
  `handled` the stage stays and the note says the outcome. After `reopened`,
  or when the outcome is corrected to `handled`, an opportunity still in
  `LOST` returns to the recorded stage. Each applies only while the view agrees
  with the event; no other event moves the opportunity of a closed lead.
  Either event for a lead that has no view is acknowledged and dropped, with a
  warning in the log.
- **Closing notes.** The note staff wrote is read from the lead's view when the
  `closed` event is processed. The event succeeds only once the note, and the
  "do not contact" mark when the customer asked for it, are written; until then
  it answers 503 and comes again, and the booking service keeps the closing. So
  does the event of a closed lead whose view does not carry `closing` at all: the
  booking service must serve it before this version is released. On
  a trashed opportunity the note is added to the contact too. A lead that has
  no view has no closing note here; the event is acknowledged and an error
  logged.
- **Closings more than a day old.** When the event of a closing is processed more
  than 24 hours after the lead was closed, only the closing note and the mark are
  written: the stage stays as it is, and no opportunity or contact is made. So a
  lead closed as lost during a longer outage keeps its stage, and a person moves
  it: while the opportunity is still open the note says so, and a warning is
  logged. If the opportunity is gone, the note is on the contact; if both are,
  there is none, and an error is logged.
- **What a trashed lead opportunity loses.** A booking whose lead's
  opportunity is in the trash gets its own opportunity: the lead's history
  stays in the trashed record and is not carried over, and restoring the
  lead's opportunity later does not move the booking back to it.
- **Records made before a lead was known.** A booking that had an
  opportunity of its own before its lead was linked keeps it; the lead and
  the booking can then remain two records.

## Licence

GNU Affero General Public License v3.0, with the additional permission described
in [LICENSE](LICENSE). Packages that upstream licenses under MIT keep that
licence. See [NOTICE](NOTICE).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).
