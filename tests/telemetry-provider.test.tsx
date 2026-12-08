import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/workspaces',
}));

import { TrackerTelemetryProvider } from '@/components/telemetry/TrackerTelemetryProvider';

describe('TrackerTelemetryProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.NEXT_PUBLIC_HUB_API_URL;
  });

  it('posts cookieless pageview events to Hub /api/telemetry', async () => {
    process.env.NEXT_PUBLIC_HUB_API_URL = 'https://hub-stag.sunshade.icu';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    global.fetch = fetchMock as unknown as typeof fetch;

    const view = render(
      <TrackerTelemetryProvider>
        <div>Tracker Shell</div>
      </TrackerTelemetryProvider>
    );

    expect(screen.getByText('Tracker Shell')).toBeInTheDocument();
    view.unmount();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hub-stag.sunshade.icu/api/telemetry');
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.events[0]).toMatchObject({
      name: 'pageview',
      appId: 'sunshade-tracker',
      path: '/workspaces',
    });
  });
});
