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
  ends with a `Booking stage: <STAGE>` line. Before moving an opportunity's
  stage, the receiver reads the newest 50 notes on that opportunity and takes
  the first such line as the stage it derived last time; it moves the stage
  only when the booking's stage differs from it. Any note line of that form
  counts, including one a person wrote: a person can add one to keep their
  stage until the booking's status really changes.
- **Leads.** With `AVORA_BOOKING_LEAD_EVENT_TYPE_PREFIX` set and a tenant's
  `lead_view_url` configured, a lead event (a customer who opened or saved an
  agreement before booking) becomes an opportunity in the quote stage, with
  an id derived from the lead's reference. A booking that converted from a
  lead names it in its view, and its events then write to that same
  opportunity, so a lead and its booking stay one record. A booking that
  already had an opportunity of its own keeps it, and its lead's events go
  there. Without the prefix, lead events are acknowledged and dropped.
- **Records people deleted** are left alone. An opportunity in the trash gets
  no updates, notes or contact. A contact in the trash is never restored; the
  opportunity is then written without a point of contact.

## Licence

GNU Affero General Public License v3.0, with the additional permission described
in [LICENSE](LICENSE). Packages that upstream licenses under MIT keep that
licence. See [NOTICE](NOTICE).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).
