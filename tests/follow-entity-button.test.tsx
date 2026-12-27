import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { FollowEntityButton } from '@/components/notifications/FollowEntityButton';

const mockGetState = vi.fn();
const mockToggle = vi.fn();

vi.mock('@/app/actions/subscriptionActions', () => ({
  getEntitySubscriptionStateAction: (...args: any[]) => mockGetState(...args),
  toggleEntitySubscriptionAction: (...args: any[]) => mockToggle(...args),
}));

describe('FollowEntityButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetState.mockResolvedValue({
      success: true,
      state: {
        subscribed: false,
        subscriptionId: null,
        followerCount: 4,
        urgencyPreference: 'TIER_2_DIGEST',
        subscribedEvents: ['STAGE_TRANSITION', 'DECREE_SERVED', 'REMEDIATION_VERIFIED', 'VOTARY_CONSENSUS'],
        canSubscribe: true,
      },
      error: null,
    });
  });

  it('renders unfollowed state with follower count and toggles optimistically', async () => {
    let resolveToggle!: (v: any) => void;
    mockToggle.mockReturnValue(
      new Promise((resolve) => {
        resolveToggle = resolve;
      })
    );

    render(
      <FollowEntityButton
        tenantSlug="sunshade"
        scope="ITEM"
        targetId="item-123"
        initialFollowerCount={4}
      />
    );

    const btn = screen.getByTestId('follow-entity-button');
    expect(btn.getAttribute('data-following')).toBe('false');
    expect(screen.getByTestId('follow-entity-count').textContent).toBe('4');

    fireEvent.click(btn);
    expect(screen.getByTestId('follow-entity-popover')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('follow-toggle-submit-btn'));

    // Optimistic state updates immediately BEFORE server resolves
    expect(btn.getAttribute('data-following')).toBe('true');
    expect(screen.getByTestId('follow-entity-count').textContent).toBe('5');

    resolveToggle({
      success: true,
      subscribed: true,
      subscriptionId: 'sub-1',
      error: null,
    });

    await waitFor(() => {
      expect(mockToggle).toHaveBeenCalledTimes(1);
    });
  });

  it('rolls back optimistic toggle when server action fails', async () => {
    mockToggle.mockResolvedValue({
      success: false,
      error: 'Network failure',
    });

    render(
      <FollowEntityButton
        tenantSlug="sunshade"
        scope="SPATIAL_H3"
        targetId="8828308281fffff"
        initialFollowerCount={2}
      />
    );

    fireEvent.click(screen.getByTestId('follow-entity-button'));
    fireEvent.click(screen.getByTestId('follow-toggle-submit-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('follow-entity-error').textContent).toContain('Network failure');
    });

    expect(screen.getByTestId('follow-entity-button').getAttribute('data-following')).toBe('false');
    expect(screen.getByTestId('follow-entity-count').textContent).toBe('2');
  });

  it('closes popover gracefully on Escape key and outside click', async () => {
    render(
      <div>
        <div data-testid="outside-area">Outside</div>
        <FollowEntityButton tenantSlug="sunshade" scope="PROJECT" targetId="proj-1" />
      </div>
    );

    fireEvent.click(screen.getByTestId('follow-entity-button'));
    expect(screen.getByTestId('follow-entity-popover')).toBeInTheDocument();

    fireEvent.mouseDown(screen.getByTestId('outside-area'));
    expect(screen.queryByTestId('follow-entity-popover')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('follow-entity-button'));
    expect(screen.getByTestId('follow-entity-popover')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('follow-entity-popover')).not.toBeInTheDocument();
  });
});
