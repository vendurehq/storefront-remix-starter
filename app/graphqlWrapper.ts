import { DocumentNode, Kind, print } from 'graphql';
import { API_URL } from './constants';
import { getSdk } from './generated/graphql';
import { fetchQuery } from './persistedQuery';
import { getSessionStorage } from './sessions';

export interface QueryOptions {
  request: Request;
}

export interface GraphqlResponse<Response> {
  errors: any[];
  data: Response;
}

export type WithHeaders<T> = T & { _headers: Headers };

const AUTH_TOKEN_SESSION_KEY = 'authToken';

// Vendure creates a session in order to answer these, and they are empty without one.
const SESSION_FIELDS = ['activeOrder', 'activeCustomer'];

async function sendQuery<Response, Variables = {}>(options: {
  query: string;
  variables?: Variables;
  headers?: Headers;
  request?: Request;
  isQuery: boolean;
  rootFields: string[];
}): Promise<
  GraphqlResponse<Response> & { headers: Headers; sentToken?: boolean }
> {
  const headers = new Headers(options.headers);
  const req = options.request;
  headers.append('Content-Type', 'application/json');
  const session = await getSessionStorage().then((sessionStorage) =>
    sessionStorage.getSession(options.request?.headers.get('Cookie')),
  );
  if (session) {
    // If we have a vendure auth token stored in the Remix session, then we
    // add it as a bearer token to the API request being sent to Vendure.
    const token = session.get(AUTH_TOKEN_SESSION_KEY);
    if (token) {
      headers.append('Authorization', `Bearer ${token}`);
    }
  }

  const { query, variables, isQuery, rootFields } = options;
  if (
    isQuery &&
    !headers.has('Authorization') &&
    rootFields.every((field) => SESSION_FIELDS.includes(field))
  ) {
    // An anonymous visitor stays anonymous: asking would hand out a session token.
    const data = Object.fromEntries(rootFields.map((field) => [field, null]));
    return {
      data: data as Response,
      errors: undefined as any,
      headers: new Headers(),
    };
  }
  if (isQuery) {
    return fetchQuery({ url: API_URL, query, variables, headers }).then(
      (response) => ({
        ...response,
        sentToken: headers.has('Authorization'),
      }),
    );
  }

  return fetch(API_URL, {
    method: 'POST',
    body: JSON.stringify({ query, variables }),
    headers,
  }).then(async (res) => ({
    ...(await res.json()),
    headers: res.headers,
  }));
}

const baseSdk = getSdk<QueryOptions, unknown>(requester);

type Sdk = typeof baseSdk;
type SdkWithHeaders = {
  [k in keyof Sdk]: (
    ...args: Parameters<Sdk[k]>
  ) => Promise<Awaited<ReturnType<Sdk[k]>> & { _headers: Headers }>;
};

export const sdk: SdkWithHeaders = baseSdk as any;

function requester<R, V>(
  doc: DocumentNode,
  vars?: V,
  options?: { headers?: Headers; request?: Request },
): Promise<R & { _headers: Headers }> {
  const operations = doc.definitions.flatMap((definition) =>
    definition.kind === Kind.OPERATION_DEFINITION ? [definition] : [],
  );
  const isQuery = operations.some(({ operation }) => operation === 'query');
  const rootFields = operations.flatMap(({ selectionSet }) =>
    selectionSet.selections.flatMap((selection) =>
      selection.kind === Kind.FIELD ? [selection.name.value] : [],
    ),
  );
  return sendQuery<R, V>({
    query: print(doc),
    variables: vars,
    isQuery,
    rootFields,
    ...options,
  }).then(async (response) => {
    // Only a mutation starts a session worth keeping.
    const token = isQuery
      ? undefined
      : response.headers.get('vendure-auth-token');
    const loggedOut = !isQuery && rootFields.includes('logout');
    // A query only gets this header when the server no longer accepts the token.
    const expired =
      !!response.sentToken &&
      response.headers.get('vendure-auth-token') !== null;
    const headers: Record<string, string> = {};
    if (token || loggedOut || expired) {
      const sessionStorage = await getSessionStorage();
      const session = await sessionStorage.getSession(
        options?.request?.headers.get('Cookie'),
      );
      if (session) {
        if (loggedOut || expired) {
          session.unset(AUTH_TOKEN_SESSION_KEY);
        } else {
          // Vendure started a new session: its token is stored in the Remix
          // session and sent as an Authorization header from now on.
          session.set(AUTH_TOKEN_SESSION_KEY, token);
        }
        headers['Set-Cookie'] = await sessionStorage.commitSession(session);
      }
    }
    headers['x-vendure-api-url'] = API_URL;
    if (response.errors) {
      console.log(
        response.errors[0].extensions?.exception?.stacktrace.join('\n') ??
          response.errors,
      );
      throw new Error(JSON.stringify(response.errors[0]));
    }
    return { ...response.data, _headers: new Headers(headers) };
  });
}
