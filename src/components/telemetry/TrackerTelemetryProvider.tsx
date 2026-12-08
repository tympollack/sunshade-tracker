'use client';

import React, { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { AnalyticsProvider, useAnalytics } from '@digitalcanopy/analytics/react';

export function resolveTrackerTelemetryEndpoint(): string {
  const configured = process.env.NEXT_PUBLIC_HUB_API_URL?.trim();
  if (configured) {
    return `${configured.replace(/\/$/, '')}/api/telemetry`;
  }
  const host = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
  if (host === 'track.sunshade.icu') {
    return 'https://hub.sunshade.icu/api/telemetry';
  }
  const isStaging =
    host.includes('-stag') ||
    host.includes('staging') ||
    host.endsWith('.vercel.app') ||
    host === 'localhost' ||
    host === '127.0.0.1';
  return isStaging
    ? 'https://hub-stag.sunshade.icu/api/telemetry'
    : 'https://hub.sunshade.icu/api/telemetry';
}

function TrackerRoutePageview() {
  const pathname = usePathname() || '/';
  const analytics = useAnalytics();

  useEffect(() => {
    analytics.pageview(pathname);
  }, [analytics, pathname]);

  return null;
}

export function TrackerTelemetryProvider({ children }: { children: React.ReactNode }) {
  const [endpoint, setEndpoint] = useState<string>(() => resolveTrackerTelemetryEndpoint());

  useEffect(() => {
    setEndpoint(resolveTrackerTelemetryEndpoint());
  }, []);

  return (
    <AnalyticsProvider
      appId="sunshade-tracker"
      endpoint={endpoint}
      batchSize={5}
      flushIntervalMs={2500}
    >
      <TrackerRoutePageview />
      {children}
    </AnalyticsProvider>
  );
}
