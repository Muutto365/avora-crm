import { useEffect } from 'react';
import { useLocation, useMatches } from 'react-router-dom';

import { getInterfaceAnalytics } from '@/avora/interface-analytics/interfaceAnalytics';
import { toRouteTemplate } from '@/avora/interface-analytics/toRouteTemplate';

const PAGEVIEW_TRACKING_DELAY_IN_MS = 500;

// Reports one page view per route change, as the route template.
export const TrackInterfacePageViewEffect = () => {
  const location = useLocation();
  const matches = useMatches();
  const leafParams = matches[matches.length - 1]?.params ?? {};
  const routeTemplate = toRouteTemplate(location.pathname, leafParams);

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      getInterfaceAnalytics().trackPageView(routeTemplate);
    }, PAGEVIEW_TRACKING_DELAY_IN_MS);

    return () => clearTimeout(timeoutId);
  }, [location.pathname, routeTemplate]);

  return null;
};
