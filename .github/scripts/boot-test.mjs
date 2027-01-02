// End-to-end smoke test against a freshly migrated server:
// provision two tenants through the internal endpoint, sign in with access
// tokens from the test identity provider (test-issuer.mjs), create an API
// key, call the REST and GraphQL APIs with it, and check that removed
// features and upstream's own sign-in are refused.
//
// Usage: BASE_URL=http://localhost:3000 AVORA_PROVISIONING_TOKEN_FILE=... \
//   TEST_ISSUER_KEYS_FILE=... BOOT_STATE_FILE=... node boot-test.mjs

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { commercialStateChecks } from './commercial-state-test.mjs';
import { testSchemaUpgrade } from './schema-upgrade-test.mjs';
import { assertServerBinding, orgToken, staffToken, startKeyServer, TENANT_A, TENANT_B, TENANT_STAFF } from './test-issuer.mjs';

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const PROVISIONING_TOKEN = readFileSync(process.env.AVORA_PROVISIONING_TOKEN_FILE, 'utf8').trim();
const RUN_ID = Date.now().toString(36);

let failures = 0;

const check = (label, condition, detail) => {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${label}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ''}`);
};

const request = async (path, { method = 'POST', body, token, headers = {} } = {}) => {
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: response.status, json };
};

const gql = (path, query, variables, options = {}) => request(path, { body: { query, variables }, ...options });

const errorsOf = (result) => result.json?.errors ?? [];

const isRemoved = (result) =>
  !result.json?.data?.[Object.keys(result.json?.data ?? {})[0]] &&
  errorsOf(result).some((error) => String(error.message).includes('is not available in this distribution'));

const provision = (tenantId, { token = PROVISIONING_TOKEN, key = `op-${RUN_ID}:step-1`, body } = {}) =>
  request(`/internal/avora/v1/tenants/${tenantId}`, {
    method: 'PUT',
    token,
    headers: key === null ? {} : { 'Idempotency-Key': key },
    body,
  });

const lifecycle = (tenantId, action, { token = PROVISIONING_TOKEN, key = `op-${RUN_ID}:${action}`, body } = {}) =>
  request(`/internal/avora/v1/tenants/${tenantId}/${action}`, {
    token,
    headers: key === null ? {} : { 'Idempotency-Key': key },
    body,
  });

const main = async () => {
  const health = await request('/healthz', { method: 'GET' });
  check('health endpoint answers ok', health.status === 200 && health.json?.status === 'ok', health);

  // Provisioning: the only way a workspace comes to exist.
  const noToken = await provision(TENANT_A, { token: null });
  check('provisioning without a token is refused (401)', noToken.status === 401, noToken);
  const wrongToken = await provision(TENANT_A, { token: `${PROVISIONING_TOKEN}x` });
  check('provisioning with a wrong token is refused (401)', wrongToken.status === 401, wrongToken);
  const personToken = await provision(TENANT_A, { token: orgToken({ sub: randomUUID(), roles: ['crm-admin'] }) });
  check('provisioning with a person\'s token is refused (401)', personToken.status === 401, personToken);
  const badTenant = await provision('not-a-tenant');
  check('a tenant id that is not a UUID is refused (400)', badTenant.status === 400, badTenant);
  const noKey = await provision(TENANT_A, { key: null });
  check('provisioning without an Idempotency-Key is refused (400)', noKey.status === 400, noKey);

  const createdA = await provision(TENANT_A, { body: { display_name: 'Tenant A' } });
  const workspaceId = createdA.json?.workspace_id;
  check(
    'provisioning a new tenant creates and activates its workspace (201)',
    createdA.status === 201 && Boolean(workspaceId) && createdA.json?.status === 'ACTIVE',
    createdA,
  );
  const againA = await provision(TENANT_A, { body: { display_name: 'Tenant A' } });
  check(
    'provisioning the same tenant again is idempotent (200, same workspace)',
    againA.status === 200 && againA.json?.workspace_id === workspaceId,
    againA,
  );
  const createdB = await provision(TENANT_B, { key: `op-${RUN_ID}:step-2` });
  const workspaceIdB = createdB.json?.workspace_id;
  check(
    'a second tenant gets a second workspace',
    createdB.status === 201 && Boolean(workspaceIdB) && workspaceIdB !== workspaceId,
    createdB,
  );
  // Concurrent calls for one new tenant: more than the server's database
  // pool has connections. Exactly one creates; the others either find it or
  // are told to retry (409); none waits on a held connection.
  const racedTenant = 'a1b2c3d4-0000-4000-8000-00000000000d';
  const raced = await Promise.all(
    Array.from({ length: 12 }, (_, index) => provision(racedTenant, { key: `op-${RUN_ID}:race-${index}` })),
  );
  const racedStatuses = raced.map((result) => result.status);
  const racedIds = new Set(raced.filter((result) => result.status < 300).map((result) => result.json?.workspace_id));
  check(
    'concurrent provisioning of one tenant creates it once, without errors',
    racedStatuses.filter((status) => status === 201).length === 1 &&
      racedStatuses.every((status) => [200, 201, 409].includes(status)) &&
      raced.every((result) => result.status !== 409 || result.json?.message === 'busy') &&
      racedIds.size === 1,
    racedStatuses,
  );
  const settled = await provision(racedTenant, { key: `op-${RUN_ID}:race-after` });
  check(
    'after the race the tenant has that one workspace',
    settled.status === 200 && racedIds.has(settled.json?.workspace_id),
    settled,
  );

  const createdStaff = await provision(TENANT_STAFF, { key: `op-${RUN_ID}:step-3` });
  const workspaceIdStaff = createdStaff.json?.workspace_id;
  check('the staff tenant gets its own workspace', createdStaff.status === 201 && Boolean(workspaceIdStaff), createdStaff);
  if (!workspaceId || !workspaceIdB || !workspaceIdStaff) return;

  const keyServer = await startKeyServer();
  try {
    await signedInChecks({ workspaceId, workspaceIdB, workspaceIdStaff });
    await suspensionChecks({ tenantId: racedTenant, workspaceId: settled.json?.workspace_id });
    await salesFieldsChecks();
    await bookingPipelineChecks();
    await commercialStateChecks({ check, defaultUrl: BASE_URL });
  } finally {
    keyServer.close();
  }

  await closedSurfaceChecks();
};

const signedInChecks = async ({ workspaceId, workspaceIdB, workspaceIdStaff }) => {
  const admin = orgToken({ sub: randomUUID(), roles: ['crm-admin'] });

  const me = await gql('/metadata', '{ currentUser { currentWorkspace { id } } }', {}, { token: admin });
  check(
    'a crm-admin of tenant A resolves to tenant A\'s workspace',
    me.json?.data?.currentUser?.currentWorkspace?.id === workspaceId,
    me.json,
  );

  const roles = await gql('/metadata', '{ getRoles { id label } }', {}, { token: admin });
  const adminRoleId = roles.json?.data?.getRoles?.find((role) => role.label === 'Admin')?.id;
  check('list roles', Boolean(adminRoleId), roles.json);

  const apiKey = await gql(
    '/metadata',
    `mutation ($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }`,
    { input: { name: 'boot test', expiresAt: '2099-01-01T00:00:00Z', roleId: adminRoleId } },
    { token: admin },
  );
  const apiKeyId = apiKey.json?.data?.createApiKey?.id;
  check('create an API key', Boolean(apiKeyId), apiKey.json);

  const keyToken = await gql(
    '/metadata',
    `mutation ($apiKeyId: UUID!, $expiresAt: String!) {
      generateApiKeyToken(apiKeyId: $apiKeyId, expiresAt: $expiresAt) { token }
    }`,
    { apiKeyId, expiresAt: '2099-01-01T00:00:00Z' },
    { token: admin },
  );
  const apiToken = keyToken.json?.data?.generateApiKeyToken?.token;
  check('issue the API key token', Boolean(apiToken), keyToken.json);
  if (!apiToken) return;

  if (process.env.BOOT_STATE_FILE) {
    writeFileSync(process.env.BOOT_STATE_FILE, JSON.stringify({ apiToken, workspaceId, workspaceIdB, workspaceIdStaff, adminRoleId }));
  }

  const companyName = `Boot Test ${RUN_ID}`;
  const createdCompany = await request('/rest/companies', { body: { name: companyName }, token: apiToken });
  check(
    'REST create with the API key (201)',
    createdCompany.status === 201 && createdCompany.json?.data?.createCompany?.name === companyName,
    createdCompany,
  );

  const listed = await request(`/rest/companies?filter=name[eq]:${encodeURIComponent(`"${companyName}"`)}`, {
    method: 'GET',
    token: apiToken,
  });
  check(
    'REST list finds the record (200)',
    listed.status === 200 && listed.json?.data?.companies?.some((company) => company.name === companyName),
    listed,
  );

  const graphqlList = await gql('/graphql', '{ companies(first: 50) { edges { node { name } } } }', {}, { token: apiToken });
  check(
    'GraphQL list with the API key',
    graphqlList.json?.data?.companies?.edges?.some((edge) => edge.node.name === companyName),
    graphqlList.json,
  );

  const badKey = await request('/rest/companies', { method: 'GET', token: 'not-a-token' });
  check('an invalid API key is refused (401)', badKey.status === 401, badKey);

  // Removed features must be refused, never silently accepted.
  const sso = await gql(
    '/metadata',
    `mutation { getAuthorizationUrlForSSO(input: { identityProviderId: "00000000-0000-0000-0000-000000000000", workspaceInviteHash: null }) { authorizationURL } }`,
    {},
  );
  check('the per-workspace SSO entry point is refused', errorsOf(sso).length > 0 && !sso.json?.data, sso.json);

  const rowLevel = await gql(
    '/metadata',
    `mutation { upsertRowLevelPermissionPredicates(input: { roleId: "${adminRoleId}", objectMetadataId: "${adminRoleId}", predicates: [], predicateGroups: [] }) { predicates { id } } }`,
    {},
    { token: admin },
  );
  check('row-level permission writes are refused', errorsOf(rowLevel).length > 0 && !rowLevel.json?.data, rowLevel.json);

  const restWorkflows = await request('/rest/workflows', { method: 'GET', token: apiToken });
  check('REST refuses workflow records', restWorkflows.status >= 400 && !restWorkflows.json?.data?.workflows, restWorkflows);

  const graphqlWorkflows = await gql('/graphql', '{ workflows(first: 1) { edges { node { id } } } }', {}, { token: apiToken });
  check(
    'GraphQL refuses workflow records',
    errorsOf(graphqlWorkflows).length > 0 && !graphqlWorkflows.json?.data?.workflows,
    graphqlWorkflows.json,
  );

  const workflowApi = await gql(
    '/metadata',
    'mutation { activateWorkflowVersion(workflowVersionId: "00000000-0000-0000-0000-000000000000") }',
    {},
    { token: admin },
  );
  check('the workflow API is not served', errorsOf(workflowApi).length > 0, workflowApi.json);

  const workflowWebhook = await request(`/webhooks/workflows/${workspaceId}/00000000-0000-0000-0000-000000000000`, { body: {} });
  check('the workflow webhook route is not served (404)', workflowWebhook.status === 404, workflowWebhook);

  const billing = await gql('/metadata', '{ currentUser { currentWorkspace { billingSubscriptions { id } } } }', {}, { token: admin });
  check('billing fields are not part of the API', errorsOf(billing).length > 0, billing.json);

  // Upstream operations a signed-in person may not use either.
  const closedForPeople = [
    ['a playground token', 'mutation { generatePlaygroundToken { token } }', {}],
    [
      'creating a workspace',
      'mutation ($input: SignUpInNewWorkspaceInput) { signUpInNewWorkspace(input: $input) { workspace { id } } }',
      { input: { displayName: `x${RUN_ID}`, subdomain: `x${RUN_ID}` } },
    ],
    [
      'activating a workspace',
      'mutation ($input: ActivateWorkspaceInput!) { activateWorkspace(data: $input) { id } }',
      { input: { displayName: 'x' } },
    ],
    [
      'minting an application token for oneself',
      'mutation ($applicationId: UUID!) { generateApplicationToken(applicationId: $applicationId) { applicationAccessToken { token } } }',
      { applicationId: randomUUID() },
    ],
    [
      'renewing an application token',
      'mutation ($token: String!) { renewApplicationToken(applicationRefreshToken: $token) { applicationAccessToken { token } } }',
      { token: 'x' },
    ],
    [
      'a front component with an application token',
      'query ($id: UUID!) { frontComponent(id: $id) { id } }',
      { id: randomUUID() },
    ],
    [
      'impersonation',
      'mutation ($userId: UUID!, $workspaceId: UUID!) { impersonate(userId: $userId, workspaceId: $workspaceId) { workspace { id } } }',
      { userId: randomUUID(), workspaceId: workspaceIdB },
    ],
  ];
  for (const [label, query, variables] of closedForPeople) {
    const result = await gql('/metadata', query, variables, { token: admin });
    check(`refused for a signed-in admin: ${label}`, isRemoved(result), result.json);
  }

  const userCount = async (token) =>
    (await gql('/metadata', '{ currentUser { currentWorkspace { id } } }', {}, { token })).json?.data?.currentUser
      ?.currentWorkspace?.id;
  check(
    'a crm-admin of tenant B resolves to tenant B\'s workspace only',
    (await userCount(orgToken({ sub: randomUUID(), roles: ['crm-admin'], tenant: TENANT_B }))) === workspaceIdB,
  );
};

// Suspend and resume (ADR-0066 §3) on a tenant no later script uses.
const suspensionChecks = async ({ tenantId, workspaceId }) => {
  const unknownTenant = randomUUID();

  for (const action of ['suspend', 'resume']) {
    const noToken = await lifecycle(tenantId, action, { token: null });
    check(`${action} without a token is refused (401)`, noToken.status === 401, noToken);
    const wrongToken = await lifecycle(tenantId, action, { token: `${PROVISIONING_TOKEN}x` });
    check(`${action} with a wrong token is refused (401)`, wrongToken.status === 401, wrongToken);
    const noKey = await lifecycle(tenantId, action, { key: null });
    check(`${action} without an Idempotency-Key is refused (400)`, noKey.status === 400, noKey);
    const badTenant = await lifecycle('not-a-tenant', action);
    check(`${action} with a tenant id that is not a UUID is refused (400)`, badTenant.status === 400, badTenant);
    const withBody = await lifecycle(tenantId, action, { body: { reason: 'unpaid' } });
    check(
      `${action} with a body is refused (400 invalid_input)`,
      withBody.status === 400 && withBody.json?.message === 'invalid_input',
      withBody,
    );
    const unknown = await lifecycle(unknownTenant, action);
    check(
      `${action} of an unknown tenant is 404 not_found`,
      unknown.status === 404 && unknown.json?.message === 'not_found',
      unknown,
    );
  }

  // A person and an API key of the tenant, while it is active.
  const admin = orgToken({ sub: randomUUID(), roles: ['crm-admin'], tenant: tenantId });
  const roles = await gql('/metadata', '{ getRoles { id label } }', {}, { token: admin });
  const adminRoleId = roles.json?.data?.getRoles?.find((role) => role.label === 'Admin')?.id;
  const apiKey = await gql(
    '/metadata',
    `mutation ($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }`,
    { input: { name: 'suspension test', expiresAt: '2099-01-01T00:00:00Z', roleId: adminRoleId } },
    { token: admin },
  );
  const keyToken = await gql(
    '/metadata',
    `mutation ($apiKeyId: UUID!, $expiresAt: String!) {
      generateApiKeyToken(apiKeyId: $apiKeyId, expiresAt: $expiresAt) { token }
    }`,
    { apiKeyId: apiKey.json?.data?.createApiKey?.id, expiresAt: '2099-01-01T00:00:00Z' },
    { token: admin },
  );
  const apiToken = keyToken.json?.data?.generateApiKeyToken?.token;
  check('an API key for the suspension tenant', Boolean(apiToken), keyToken.json);

  const companyName = `Suspension Test ${RUN_ID}`;
  const before = await request('/rest/companies', { body: { name: companyName }, token: apiToken });
  check('the active tenant\'s API key writes a record (201)', before.status === 201, before);

  const listCompany = (token) =>
    request(`/rest/companies?filter=name[eq]:${encodeURIComponent(`"${companyName}"`)}`, { method: 'GET', token });

  try {
    const suspended = await lifecycle(tenantId, 'suspend');
    check(
      'suspend answers 200 with the tenant, its workspace and SUSPENDED',
      suspended.status === 200 &&
        suspended.json?.tenant_id === tenantId &&
        suspended.json?.workspace_id === workspaceId &&
        suspended.json?.status === 'SUSPENDED',
      suspended,
    );
    const suspendedAgain = await lifecycle(tenantId, 'suspend', { key: `op-${RUN_ID}:suspend-again` });
    check(
      'suspending a suspended tenant is idempotent (200, SUSPENDED)',
      suspendedAgain.status === 200 && suspendedAgain.json?.status === 'SUSPENDED',
      suspendedAgain,
    );

    const personRest = await listCompany(admin);
    check('a suspended tenant refuses a person on REST (403)', personRest.status === 403, personRest);
    const personGraphql = await gql('/metadata', '{ currentUser { currentWorkspace { id } } }', {}, { token: admin });
    check(
      'a suspended tenant refuses a person on GraphQL',
      errorsOf(personGraphql).length > 0 && !personGraphql.json?.data?.currentUser,
      personGraphql.json,
    );
    const newPerson = await listCompany(orgToken({ sub: randomUUID(), roles: ['crm-member'], tenant: tenantId }));
    check('a suspended tenant refuses a person signing in for the first time (403)', newPerson.status === 403, newPerson);
    const keyRest = await listCompany(apiToken);
    check('a suspended tenant refuses its API key on REST (403)', keyRest.status === 403, keyRest);
    const keyGraphql = await gql('/graphql', '{ companies(first: 1) { edges { node { id } } } }', {}, { token: apiToken });
    check(
      'a suspended tenant refuses its API key on GraphQL',
      errorsOf(keyGraphql).length > 0 && !keyGraphql.json?.data?.companies,
      keyGraphql.json,
    );

    const renamed = await provision(tenantId, { key: `op-${RUN_ID}:rename`, body: { display_name: 'Renamed while suspended' } });
    check(
      'provisioning a suspended tenant applies the name and leaves it SUSPENDED (200)',
      renamed.status === 200 && renamed.json?.workspace_id === workspaceId && renamed.json?.status === 'SUSPENDED',
      renamed,
    );
    const stillRefused = await listCompany(apiToken);
    check('after provisioning the tenant is still refused (403)', stillRefused.status === 403, stillRefused);
  } finally {
    const resumed = await lifecycle(tenantId, 'resume');
    check(
      'resume answers 200 with ACTIVE',
      resumed.status === 200 && resumed.json?.workspace_id === workspaceId && resumed.json?.status === 'ACTIVE',
      resumed,
    );
  }

  const resumedAgain = await lifecycle(tenantId, 'resume', { key: `op-${RUN_ID}:resume-again` });
  check(
    'resuming an active tenant is idempotent (200, ACTIVE)',
    resumedAgain.status === 200 && resumedAgain.json?.status === 'ACTIVE',
    resumedAgain,
  );

  // Nothing was deleted: the record written before suspension is there.
  const after = await listCompany(apiToken);
  check(
    'after resume the API key works and the data is intact',
    after.status === 200 && after.json?.data?.companies?.some((company) => company.name === companyName),
    after,
  );
  const personAfter = await gql('/metadata', '{ currentUser { currentWorkspace { id } } }', {}, { token: admin });
  check(
    'after resume the person signs in again',
    personAfter.json?.data?.currentUser?.currentWorkspace?.id === workspaceId,
    personAfter.json,
  );
};

// The fields the sales service writes: provisioning made them, so a logged
// call's update is taken by both objects, and the unique one refuses a
// second company without getting in the way of companies that have none.
const salesFieldsChecks = async () => {
  const token = orgToken({ sub: randomUUID(), roles: ['crm-admin'] });
  const contactedAt = '2026-12-24T12:00:00.000Z';
  const fields = {
    prospectStage: 'CONTACTED',
    source: 'IMPORT',
    lastContactedAt: contactedAt,
    sidosActorId: randomUUID(),
    sidosRef: 'reference',
    businessId: '1234567-8',
    queryRef: 'query',
    employees: 12,
  };
  const companies = [];
  for (const label of ['first', 'second']) {
    const created = await request('/rest/companies', { body: { name: `Sales ${label} ${RUN_ID}` }, token });
    check(`a company without the sales fields is created (${label})`, created.status === 201, created);
    companies.push(created.json?.data?.createCompany?.id);
  }
  const updated = await request(`/rest/companies/${companies[0]}`, { method: 'PATCH', body: fields, token });
  check('a company takes every field the sales service writes', updated.status === 200, updated);
  const company = (await request(`/rest/companies/${companies[0]}`, { method: 'GET', token })).json?.data?.company;
  check(
    'and answers them as they were written',
    Object.entries(fields).every(([name, value]) => company?.[name] === value),
    company,
  );
  const duplicate = await request(`/rest/companies/${companies[1]}`, {
    method: 'PATCH',
    body: { sidosActorId: fields.sidosActorId },
    token,
  });
  check('a second company with the same organization ID is refused', duplicate.status >= 400 && duplicate.status < 500, duplicate);

  const person = await request('/rest/people', { body: { name: { firstName: 'Sales', lastName: 'Person' } }, token });
  const personId = person.json?.data?.createPerson?.id;
  await request(`/rest/people/${personId}`, { method: 'PATCH', body: { lastContactedAt: contactedAt, city: 'Tampere' }, token });
  const stored = (await request(`/rest/people/${personId}`, { method: 'GET', token })).json?.data?.person;
  check(
    'a person takes the last contact and the city',
    stored?.lastContactedAt === contactedAt && stored?.city === 'Tampere',
    stored,
  );
  const readMark = async () =>
    (await request(`/rest/people/${personId}`, { method: 'GET', token })).json?.data?.person?.doNotContact;
  check('a new person may be contacted', stored?.doNotContact === false, stored);
  await request(`/rest/people/${personId}`, { method: 'PATCH', body: { doNotContact: true }, token });
  const marked = await readMark();
  check('a person is marked not to be contacted', marked === true, marked);
  await request(`/rest/people/${personId}`, { method: 'PATCH', body: { doNotContact: false }, token });
  const cleared = await readMark();
  check('and the mark is cleared again', cleared === false, cleared);
};

// The booking stages: only for the tenant AVORA_BOOKING_VIEW_CLIENTS lists
// (the staff tenant), and the repair of opportunities written before their
// workspace had them.
const bookingPipelineChecks = async () => {
  const bookingStages = ['PRICE_SEEN', 'QUOTE_SENT', 'MANUAL_REVIEW', 'FOLLOW_UP', 'LOST'];
  const stageOptions = async (token) => {
    const result = await gql(
      '/metadata',
      '{ objects(paging: { first: 200 }) { edges { node { nameSingular fieldsList { name options } } } } }',
      {},
      { token },
    );
    const opportunity = result.json?.data?.objects?.edges?.find(({ node }) => node.nameSingular === 'opportunity');
    return opportunity?.node.fieldsList.find((field) => field.name === 'stage')?.options?.map(({ value }) => value);
  };
  const standardStages = ['NEW', 'SCREENING', 'MEETING', 'PROPOSAL', 'CUSTOMER'];
  const admin = staffToken({ sub: randomUUID(), roles: ['crm-admin'] });
  const withBooking = await stageOptions(admin);
  check(
    'a tenant with a booking service has the booking stages after the standard ones',
    JSON.stringify(withBooking) === JSON.stringify([...standardStages, ...bookingStages]),
    withBooking,
  );
  const withoutBooking = await stageOptions(orgToken({ sub: randomUUID(), roles: ['crm-admin'] }));
  check(
    'a tenant without a booking service has the standard stages only',
    JSON.stringify(withoutBooking) === JSON.stringify(standardStages),
    withoutBooking,
  );

  // Records with the integration's own author: an API key's name is the
  // author name of what it writes.
  const roles = await gql('/metadata', '{ getRoles { id label } }', {}, { token: admin });
  const adminRoleId = roles.json?.data?.getRoles?.find((role) => role.label === 'Admin')?.id;
  const apiKey = await gql(
    '/metadata',
    `mutation ($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }`,
    { input: { name: 'Booking', expiresAt: '2099-01-01T00:00:00Z', roleId: adminRoleId } },
    { token: admin },
  );
  const keyToken = await gql(
    '/metadata',
    `mutation ($apiKeyId: UUID!, $expiresAt: String!) {
      generateApiKeyToken(apiKeyId: $apiKeyId, expiresAt: $expiresAt) { token }
    }`,
    { apiKeyId: apiKey.json?.data?.createApiKey?.id, expiresAt: '2099-01-01T00:00:00Z' },
    { token: admin },
  );
  const token = keyToken.json?.data?.generateApiKeyToken?.token;
  const opportunityWithMarker = async (label, stage) => {
    const opportunity = await request('/rest/opportunities', { body: { name: label, ...(stage ? { stage } : {}) }, token });
    const id = opportunity.json?.data?.createOpportunity?.id;
    const note = await request('/rest/notes', {
      body: { title: label, bodyV2: { blocknote: null, markdown: 'Booking stage: LOST' } },
      token,
    });
    const target = await request('/rest/noteTargets', {
      body: { noteId: note.json?.data?.createNote?.id, targetOpportunityId: id },
      token,
    });
    check(`seed an opportunity with a stage marker: ${label}`, Boolean(id) && target.status === 201, { opportunity, note, target });
    return id;
  };
  const stageOf = async (id) =>
    (await request(`/rest/opportunities/${id}`, { method: 'GET', token })).json?.data?.opportunity?.stage;

  const unstaged = await opportunityWithMarker('written without its stage');
  const moved = await opportunityWithMarker('moved by a person', 'PROPOSAL');
  check('an opportunity written without a stage is in the default one', (await stageOf(unstaged)) === 'NEW');

  const repaired = await provision(TENANT_STAFF, { key: `op-${RUN_ID}:repair` });
  check('provisioning the booking tenant again answers 200', repaired.status === 200, repaired);
  const repairedStage = await stageOf(unstaged);
  check('it repairs an opportunity written without its stage', repairedStage === 'LOST', repairedStage);
  const movedStage = await stageOf(moved);
  check('it leaves a stage a person set', movedStage === 'PROPOSAL', movedStage);

  await request(`/rest/opportunities/${unstaged}`, { method: 'PATCH', body: { stage: 'NEW' }, token });
  await provision(TENANT_STAFF, { key: `op-${RUN_ID}:repair-again` });
  const resetStage = await stageOf(unstaged);
  check('a repaired opportunity a person moves back stays there', resetStage === 'NEW', resetStage);
};

const closedSurfaceChecks = async () => {
  const email = `closed-${RUN_ID}@example.test`;
  const password = `Closed-${RUN_ID}-pass`;
  const origin = 'http://localhost:3001';

  const closedPublic = [
    ['password sign-up', 'mutation ($email: String!, $password: String!) { signUp(email: $email, password: $password) { availableWorkspaces { availableWorkspacesForSignIn { id } } } }', { email, password }],
    ['password sign-in', 'mutation ($email: String!, $password: String!) { signIn(email: $email, password: $password) { availableWorkspaces { availableWorkspacesForSignIn { id } } } }', { email, password }],
    [
      'login token from credentials',
      'mutation ($email: String!, $password: String!, $origin: String!) { getLoginTokenFromCredentials(email: $email, password: $password, origin: $origin) { loginToken { token } } }',
      { email, password, origin },
    ],
    [
      'login token exchange',
      'mutation ($loginToken: String!, $origin: String!) { getAuthTokensFromLoginToken(loginToken: $loginToken, origin: $origin) { tokens { accessOrWorkspaceAgnosticToken { token } } } }',
      { loginToken: 'x', origin },
    ],
    [
      'one-time code',
      'mutation ($otp: String!, $loginToken: String!, $captchaToken: String, $origin: String!) { getAuthTokensFromOTP(otp: $otp, loginToken: $loginToken, captchaToken: $captchaToken, origin: $origin) { tokens { accessOrWorkspaceAgnosticToken { token } } } }',
      { otp: '000000', loginToken: 'x', captchaToken: null, origin },
    ],
    ['token renewal', 'mutation ($appToken: String!) { renewToken(appToken: $appToken) { tokens { accessOrWorkspaceAgnosticToken { token } } } }', { appToken: 'x' }],
    ['the account lookup', 'query ($email: String!) { checkUserExists(email: $email) { exists } }', { email }],
    ['password reset mail', 'mutation ($email: String!) { emailPasswordResetLink(email: $email) { success } }', { email }],
    [
      'password reset',
      'mutation ($token: String!, $password: String!) { updatePasswordViaResetToken(passwordResetToken: $token, newPassword: $password) { success } }',
      { token: 'x', password },
    ],
    [
      'two-factor provisioning',
      'mutation ($loginToken: String!, $origin: String!) { initiateOTPProvisioning(loginToken: $loginToken, origin: $origin) { uri } }',
      { loginToken: 'x', origin },
    ],
    ['the public workspace query', 'query ($origin: String!) { getPublicWorkspaceDataByDomain(origin: $origin) { id } }', { origin }],
  ];
  for (const [label, query, variables] of closedPublic) {
    const result = await gql('/metadata', query, variables);
    check(`closed: ${label}`, isRemoved(result), result.json);
  }

  const closedRoutes = [
    ['GET', '/auth/google'],
    ['GET', '/auth/microsoft'],
    ['GET', '/auth/google-apis/get-access-token'],
    ['GET', '/auth/microsoft-apis/get-access-token'],
    ['POST', '/oauth/register'],
    ['POST', '/oauth/token'],
    ['GET', '/.well-known/oauth-authorization-server'],
    ['GET', '/client-config'],
  ];
  for (const [method, path] of closedRoutes) {
    const result = await request(path, { method, body: method === 'POST' ? {} : undefined });
    // The guard's own message, so that a route that does not exist at all
    // (a typo here) cannot pass as closed.
    check(
      `closed (404): ${method} ${path}`,
      result.status === 404 && JSON.stringify(result.json).includes('Not available in this distribution'),
      result,
    );
  }

  const cookieOnly = await request('/rest/companies', { method: 'GET', headers: { Cookie: 'twenty-session=anything' } });
  check('a session cookie is not a credential (401)', cookieOnly.status === 401, cookieOnly);

  await testSchemaUpgrade({ check, tenantId: TENANT_A, provisioningToken: PROVISIONING_TOKEN });
};

assertServerBinding();

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    console.log(failures === 0 ? '\nAll boot checks passed.' : `\n${failures} boot check(s) failed.`);
    process.exitCode = failures === 0 ? 0 : 1;
  });
