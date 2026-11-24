// End-to-end smoke test against a freshly migrated server:
// sign up, create a workspace, sign in with a password, create an API key,
// call the REST and GraphQL APIs with it, and check that removed features
// are refused.
//
// Usage: BASE_URL=http://localhost:3000 FRONT_DOMAIN=localhost node boot-test.mjs

const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const FRONT_DOMAIN = process.env.FRONT_DOMAIN ?? 'localhost';
const FRONT_PORT = process.env.FRONT_PORT ?? '3001';
const RUN_ID = Date.now().toString(36);
const EMAIL = `boot-${RUN_ID}@example.com`;
const PASSWORD = `Boot-test-${RUN_ID}-pass`;
const SUBDOMAIN = `boot${RUN_ID}`;

let failures = 0;

const check = (label, condition, detail) => {
  if (condition) {
    console.log(`ok   ${label}`);
    return;
  }
  failures += 1;
  console.log(`FAIL ${label}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ''}`);
};

const request = async (path, { method = 'POST', body, token, origin } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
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

const gql = (path, query, variables, options = {}) =>
  request(path, { body: { query, variables }, ...options });

const errorsOf = (result) => result.json?.errors ?? [];

const main = async () => {
  const health = await request('/healthz', { method: 'GET' });
  check('health endpoint answers ok', health.status === 200 && health.json?.status === 'ok', health);

  const signUp = await gql(
    '/metadata',
    `mutation ($email: String!, $password: String!) {
      signUp(email: $email, password: $password) {
        tokens { accessOrWorkspaceAgnosticToken { token } }
      }
    }`,
    { email: EMAIL, password: PASSWORD },
  );
  const agnosticToken = signUp.json?.data?.signUp?.tokens?.accessOrWorkspaceAgnosticToken?.token;
  check('sign up with email and password', Boolean(agnosticToken), signUp.json);
  if (!agnosticToken) return;

  const created = await gql(
    '/metadata',
    `mutation ($input: SignUpInNewWorkspaceInput) {
      signUpInNewWorkspace(input: $input) {
        loginToken { token }
        workspace { id workspaceUrls { subdomainUrl } }
      }
    }`,
    { input: { displayName: SUBDOMAIN, subdomain: SUBDOMAIN } },
    { token: agnosticToken },
  );
  const workspace = created.json?.data?.signUpInNewWorkspace?.workspace;
  const loginToken = created.json?.data?.signUpInNewWorkspace?.loginToken?.token;
  const workspaceUrl = workspace?.workspaceUrls?.subdomainUrl;
  check(
    'create a workspace on its own subdomain',
    Boolean(loginToken) && workspaceUrl?.startsWith(`http://${SUBDOMAIN}.${FRONT_DOMAIN}`),
    created.json,
  );
  if (!loginToken) return;
  const origin = `http://${SUBDOMAIN}.${FRONT_DOMAIN}:${FRONT_PORT}`;

  const exchanged = await gql(
    '/metadata',
    `mutation ($loginToken: String!, $origin: String!) {
      getAuthTokensFromLoginToken(loginToken: $loginToken, origin: $origin) {
        tokens { accessOrWorkspaceAgnosticToken { token } }
      }
    }`,
    { loginToken, origin },
    { origin },
  );
  const accessToken =
    exchanged.json?.data?.getAuthTokensFromLoginToken?.tokens?.accessOrWorkspaceAgnosticToken?.token;
  check('exchange the login token for an access token', Boolean(accessToken), exchanged.json);
  if (!accessToken) return;

  const activated = await gql(
    '/metadata',
    `mutation ($input: ActivateWorkspaceInput!) {
      activateWorkspace(data: $input) { id activationStatus subdomain }
    }`,
    { input: { displayName: SUBDOMAIN } },
    { token: accessToken, origin },
  );
  check(
    'activate the workspace (status ACTIVE)',
    activated.json?.data?.activateWorkspace?.activationStatus === 'ACTIVE',
    activated.json,
  );

  const me = await gql(
    '/metadata',
    '{ currentUser { email currentWorkspace { id subdomain } } }',
    {},
    { token: accessToken, origin },
  );
  check(
    'current user resolves to the new workspace',
    me.json?.data?.currentUser?.currentWorkspace?.subdomain === SUBDOMAIN,
    me.json,
  );

  const signIn = await gql(
    '/metadata',
    `mutation ($email: String!, $password: String!, $origin: String!) {
      getLoginTokenFromCredentials(email: $email, password: $password, origin: $origin) {
        loginToken { token }
      }
    }`,
    { email: EMAIL, password: PASSWORD, origin },
    { origin },
  );
  check(
    'password sign-in on the workspace subdomain',
    Boolean(signIn.json?.data?.getLoginTokenFromCredentials?.loginToken?.token),
    signIn.json,
  );

  const wrongPassword = await gql(
    '/metadata',
    `mutation ($email: String!, $password: String!, $origin: String!) {
      getLoginTokenFromCredentials(email: $email, password: $password, origin: $origin) {
        loginToken { token }
      }
    }`,
    { email: EMAIL, password: `${PASSWORD}-wrong`, origin },
    { origin },
  );
  check('a wrong password is refused', errorsOf(wrongPassword).length > 0, wrongPassword.json);

  const roles = await gql('/metadata', '{ getRoles { id label } }', {}, { token: accessToken, origin });
  const adminRoleId = roles.json?.data?.getRoles?.find((role) => role.label === 'Admin')?.id;
  check('list roles', Boolean(adminRoleId), roles.json);

  const apiKey = await gql(
    '/metadata',
    `mutation ($input: CreateApiKeyInput!) { createApiKey(input: $input) { id } }`,
    { input: { name: 'boot test', expiresAt: '2099-01-01T00:00:00Z', roleId: adminRoleId } },
    { token: accessToken, origin },
  );
  const apiKeyId = apiKey.json?.data?.createApiKey?.id;
  check('create an API key', Boolean(apiKeyId), apiKey.json);

  const keyToken = await gql(
    '/metadata',
    `mutation ($apiKeyId: UUID!, $expiresAt: String!) {
      generateApiKeyToken(apiKeyId: $apiKeyId, expiresAt: $expiresAt) { token }
    }`,
    { apiKeyId, expiresAt: '2099-01-01T00:00:00Z' },
    { token: accessToken, origin },
  );
  const apiToken = keyToken.json?.data?.generateApiKeyToken?.token;
  check('issue the API key token', Boolean(apiToken), keyToken.json);
  if (!apiToken) return;

  if (process.env.BOOT_STATE_FILE) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      process.env.BOOT_STATE_FILE,
      JSON.stringify({ apiToken, workspaceId: workspace.id, adminRoleId }),
    );
  }

  const companyName = `Boot Test ${RUN_ID}`;
  const createdCompany = await request('/rest/companies', {
    body: { name: companyName },
    token: apiToken,
  });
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

  const graphqlList = await gql(
    '/graphql',
    '{ companies(first: 50) { edges { node { name } } } }',
    {},
    { token: apiToken },
  );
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
    { origin },
  );
  check('the per-workspace SSO entry point is refused', errorsOf(sso).length > 0 && !sso.json?.data, sso.json);

  const rowLevel = await gql(
    '/metadata',
    `mutation { upsertRowLevelPermissionPredicates(input: { roleId: "${adminRoleId}", objectMetadataId: "${adminRoleId}", predicates: [], predicateGroups: [] }) { predicates { id } } }`,
    {},
    { token: accessToken, origin },
  );
  check('row-level permission writes are refused', errorsOf(rowLevel).length > 0 && !rowLevel.json?.data, rowLevel.json);

  // Workflows are disabled: the record APIs and the workflow API refuse.
  const restWorkflows = await request('/rest/workflows', { method: 'GET', token: apiToken });
  check(
    'REST refuses workflow records',
    restWorkflows.status >= 400 && !restWorkflows.json?.data?.workflows,
    restWorkflows,
  );

  const graphqlWorkflows = await gql(
    '/graphql',
    '{ workflows(first: 1) { edges { node { id } } } }',
    {},
    { token: apiToken },
  );
  check(
    'GraphQL refuses workflow records',
    errorsOf(graphqlWorkflows).length > 0 && !graphqlWorkflows.json?.data?.workflows,
    graphqlWorkflows.json,
  );

  const workflowApi = await gql(
    '/metadata',
    'mutation { activateWorkflowVersion(workflowVersionId: "00000000-0000-0000-0000-000000000000") }',
    {},
    { token: accessToken, origin },
  );
  check('the workflow API is not served', errorsOf(workflowApi).length > 0, workflowApi.json);

  const workflowWebhook = await request(`/webhooks/workflows/${workspace.id}/00000000-0000-0000-0000-000000000000`, {
    body: {},
  });
  check('the workflow webhook route is not served (404)', workflowWebhook.status === 404, workflowWebhook);

  // No workspace cap: more than five workspaces can be created.
  let extraWorkspaces = 0;
  for (let index = 0; index < 6; index += 1) {
    const extra = await gql(
      '/metadata',
      `mutation ($input: SignUpInNewWorkspaceInput) {
        signUpInNewWorkspace(input: $input) { workspace { id } }
      }`,
      { input: { displayName: `${SUBDOMAIN}x${index}`, subdomain: `${SUBDOMAIN}x${index}` } },
      { token: agnosticToken },
    );
    if (extra.json?.data?.signUpInNewWorkspace?.workspace?.id) extraWorkspaces += 1;
    else check(`extra workspace ${index + 1}`, false, extra.json);
  }
  check('six more workspaces can be created (no workspace cap)', extraWorkspaces === 6);

  const billing = await gql(
    '/metadata',
    '{ currentUser { currentWorkspace { billingSubscriptions { id } } } }',
    {},
    { token: accessToken, origin },
  );
  check('billing fields are not part of the API', errorsOf(billing).length > 0, billing.json);
};

main()
  .catch((error) => {
    failures += 1;
    console.error(error);
  })
  .finally(() => {
    console.log(failures === 0 ? '\nAll boot checks passed.' : `\n${failures} boot check(s) failed.`);
    process.exitCode = failures === 0 ? 0 : 1;
  });
