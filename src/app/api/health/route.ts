import { createHealthRouteHandler } from '@digitalcanopy/health';

export const GET = createHealthRouteHandler({
  appId: 'sunshade-tracker',
  displayName: 'SunShade Tracker',
});
