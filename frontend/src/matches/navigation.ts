export function matchHref(match: string, team: string, category: string) {
  const scope = new URLSearchParams({ team, category });
  return `/app/matches/${encodeURIComponent(match)}?${scope}`;
}

export const unavailableMatchList = '/app?notice=match-unavailable';

export const teamKey = 'football-review-selected-team';
export const categoryKey = 'football-review-selected-category';
