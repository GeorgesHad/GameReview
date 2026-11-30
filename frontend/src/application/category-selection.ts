import type { Category } from '../../../shared/contracts/accounts';

export function categoryPreferenceKey(user: string, team: string) {
  return `football-review-category:${user}:${team}`;
}

export function resolveCategory(categories: Category[], remembered: string | null | undefined) {
  return categories.find(({ id }) => id === remembered) ?? (categories.length === 1 ? categories[0] : undefined);
}
