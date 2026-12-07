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

## Licence

GNU Affero General Public License v3.0, with the additional permission described
in [LICENSE](LICENSE). Packages that upstream licenses under MIT keep that
licence. See [NOTICE](NOTICE).

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).
