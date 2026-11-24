// Turns a concrete path into the route it matched, so a page view never
// carries a record id, a name or any other value from the URL. Every matched
// route parameter becomes `:name`; anything that still looks like an id or
// an address is replaced as well, in case a path segment is not a parameter.
const UUID_SEGMENT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT = /^\d{4,}$/;

const safeDecode = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

export const toRouteTemplate = (
  pathname: string,
  params: Record<string, string | undefined>,
): string => {
  const namedParams = Object.entries(params).filter(
    ([name, value]) => name !== '*' && typeof value === 'string' && value !== '',
  );
  const splat = params['*'];

  let template = pathname
    .split('/')
    .map((segment) => {
      if (segment === '') {
        return segment;
      }

      const decoded = safeDecode(segment);
      const matched = namedParams.find(([, value]) => value === decoded);

      if (matched !== undefined) {
        return `:${matched[0]}`;
      }

      if (
        UUID_SEGMENT.test(decoded) ||
        NUMERIC_SEGMENT.test(decoded) ||
        decoded.includes('@')
      ) {
        return ':id';
      }

      return segment;
    })
    .join('/');

  if (typeof splat === 'string' && splat !== '') {
    const splatIndex = template.lastIndexOf(splat);

    if (splatIndex >= 0) {
      template = `${template.slice(0, splatIndex)}*`;
    }
  }

  return template;
};
