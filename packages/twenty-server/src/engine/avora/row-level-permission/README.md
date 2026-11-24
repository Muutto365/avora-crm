# Row-level permissions: not part of this distribution

Upstream's row-level permission feature is not distributed here. The database
tables still exist (created by the open-source migrations), and the metadata
framework still knows the two entity types, so this module provides:

- the two TypeORM entities, typed from the open-source migrations and the
  relation registries in `metadata-modules/flat-entity/constant`;
- the flat and migration-action types, built with the same generic helpers
  every other metadata entity uses;
- placeholders that refuse: migration builders reject any create, update or
  delete; action handlers throw; caches refuse to serve a workspace that has
  any predicate rows; the query-layer hooks throw if predicates are present.

Nothing here filters rows. A workspace that somehow holds predicates is
refused rather than served without them.
