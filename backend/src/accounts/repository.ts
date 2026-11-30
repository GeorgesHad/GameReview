import { entityId } from '../../../shared/contracts/accounts';
import type { AccountIdentity, BulkNameStatus, CategoryDependencies, Member, MemberUpdate, PlayerOption, Role } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';
import { serverHeaders, supabaseFetch } from './supabase';
import type { AuthConfig } from './supabase';

const databaseErrors = {
  BULK_ATTEMPT_REUSED: [409, 'This row was already submitted with different details. Start a new row to change it.'],
  BULK_AUTH_PENDING: [409, 'The sign-in service has not confirmed this account yet. Retry the same row.'],
  INVALID_INPUT: [422, 'Check the fields and try again.'],
  USERNAME_TAKEN: [409, 'That username is already taken. Choose another one.'],
  USERNAME_CHANGE_RESTRICTED: [403, 'A team admin can change the username of an active player account managed by this team.'],
  ROSTER_SCOPE_REQUIRED: [403, 'You do not have coaching access to this roster.'],
  COACH_MANAGEMENT_REQUIRED: [403, 'An admin of this team is required for this change.'],
  SELF_MANAGEMENT_FORBIDDEN: [403, 'Ask another authorized coach to update your membership.'],
  LINK_APPROVAL_REQUIRED: [403, 'Ask the owner to approve linking this user to the team.'],
  PASSWORD_RESET_RESTRICTED: [403, 'This account requires its own password change or owner recovery.'],
  PLAYER_REQUIRED: [409, 'This membership cannot be deleted. Check the member’s role and database migration status.'],
  ADMIN_REMOVAL_FORBIDDEN: [403, 'Admin memberships are protected from deletion.'],
  MEMBER_NOT_FOUND: [404, 'This membership was not found in the selected roster.'],
  CATEGORY_NOT_FOUND: [404, 'This category was not found in the selected team.'],
  CATEGORY_CHANGED: [409, 'This category was renamed. Refresh and review it before deleting.'],
  CATEGORY_HAS_MATCHES: [409, 'Remove all matches in this category, including archived matches, and finish their video cleanup before deleting the category.'],
  CATEGORY_NAME_TAKEN: [409, 'A category already uses this name in the team.'],
  MEMBERSHIP_UNAVAILABLE: [409, 'This account already has a membership record. Ask a team admin to check its status.'],
  LAST_ADMIN: [409, 'Keep at least one active admin on the team.'],
  COACH_TRANSITION_REQUIRED: [409, 'Change the role to regular coach before elevating or changing to player.'],
  PASSWORD_RESET_PENDING: [409, 'A password reset is still in progress. Try again in two minutes.'],
} as const;

export class AccountsRepository {
  constructor(private readonly config: AuthConfig, private readonly actor: string) {}

  me() { return this.rpc<AccountIdentity>('app_me'); }

  updateProfile(displayName: string) {
    return this.rpc('app_update_profile', { p_name: displayName });
  }

  roster(team: string, category: string | null, after: string | null) {
    return this.rpc<Member[]>('app_org_roster', { p_team: team, p_category: category, p_after: after });
  }

  saveCategory(team: string, category: string | null, name: string) {
    return this.rpc<string>('app_save_category', { p_team: team, p_category: category, p_name: name });
  }

  removeCategory(team: string, category: string, remove: boolean, name: string | null = null) {
    return this.rpc<CategoryDependencies>('app_category_removal', { p_team: team, p_category: category, p_delete: remove, p_name: name });
  }

  directory(team: string, query: { q?: string | undefined; role?: Role | undefined; category?: string | undefined; status?: 'active' | 'inactive' | undefined; after?: string | undefined }) {
    return this.rpc<Member[]>('app_members_directory', {
      p_team: team, p_search: query.q ?? '', p_role: query.role ?? null, p_category: query.category === 'unassigned' ? null : query.category ?? null,
      p_unassigned: query.category === 'unassigned',
      p_active: query.status === undefined ? null : query.status === 'active', p_after: query.after ?? null,
    });
  }

  availablePlayers(team: string, category: string, query: { q?: string | undefined; after?: string | undefined }) {
    return this.rpc<PlayerOption[]>('app_available_players', { p_team: team, p_category: category, p_search: query.q ?? '', p_after: query.after ?? null });
  }

  assignPlayer(team: string, category: string, memberId: string) {
    return this.rpc('app_assign_existing_player', { p_team: team, p_category: category, p_member: memberId });
  }

  bulkNames(team: string, categories: string[], names: string[]) {
    return this.rpc<Record<string, BulkNameStatus>>('app_bulk_player_names', { p_team: team, p_categories: categories, p_names: names });
  }

  bulkCreate(team: string, categories: string[], attempt: string, username: string, name: string, finish: boolean) {
    return this.rpc<{ memberId: string | null; userId: string | null }>('app_bulk_player_create',
      { p_team: team, p_categories: categories, p_attempt: attempt, p_username: username, p_name: name, p_finish: finish });
  }

  bulkAssign(team: string, categories: string[], username: string) {
    return this.rpc<string>('app_bulk_assign_player', { p_team: team, p_categories: categories, p_username: username });
  }

  checkProvisioning(team: string, category: string, role: 'player' | 'coach', username: string) {
    return this.rpc('app_check_account_creation', { p_team: team, p_category: category, p_role: role, p_username: username });
  }

  createRosterAccount(team: string, category: string, userId: string, displayName: string, role: 'player' | 'coach', username: string) {
    return this.rpc<string>('app_create_roster_account', { p_team: team, p_category: category, p_user: userId,
      p_name: displayName, p_role: role, p_username: username });
  }

  addMember(team: string, category: string, userId: string, displayName: string, role: 'player' | 'coach', link: boolean) {
    return this.rpc<string>('app_org_add_member', { p_team: team, p_category: category, p_user: userId,
      p_name: displayName, p_role: role, p_link: link });
  }

  updateCategoryMember(team: string, category: string, id: string, displayName: string | null, remove: boolean) {
    return this.rpc('app_update_category_member', { p_team: team, p_category: category, p_member: id,
      p_name: displayName, p_remove: remove });
  }

  updateMember(team: string, id: string, member: MemberUpdate) {
    return this.rpc('app_update_team_member', { p_team: team, p_member: id, p_name: member.displayName,
      p_role: member.role, p_active: member.active });
  }

  changeMemberCategories(team: string, member: string, add: string[], remove: string[]) {
    return this.rpc('app_change_member_categories', { p_team: team, p_member: member, p_add: add, p_remove: remove });
  }

  changePlayerUsername(team: string, member: string, username: string) {
    return this.rpc('app_change_player_username', { p_team: team, p_member: member, p_username: username });
  }

  removeTeamMember(team: string, id: string) {
    return this.rpc('app_remove_team_player', { p_team: team, p_member: id });
  }

  beginReset(team: string, category: string | null, member: string) {
    return this.rpc<{ userId: string; lease: string }>('app_begin_password_reset', { p_team: team, p_category: category, p_member: member });
  }

  async finishReset(userId: string, lease: string) {
    const response = await this.request('rest/v1/rpc/app_finish_password_reset', 'POST', { p_user: userId, p_lease: lease });
    if (!response.ok) throw new Error('Password reset lease cleanup failed');
  }

  async createIdentity(email: string, password: string, attempt?: string) {
    const response = await this.request('auth/v1/admin/users', 'POST', { email, password, email_confirm: true, ...(attempt && { app_metadata: { game_review_bulk_row: attempt } }) });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const code = data?.error_code ?? data?.code;
      if (response.status === 409 || code === 'email_exists' || code === 'user_already_exists') {
        throw new ApiError(409, 'USERNAME_TAKEN', 'That username is already taken. Choose another one.');
      }
      if (code === 'weak_password') throw new ApiError(422, 'PASSWORD_REJECTED', 'Choose a password that meets the project password policy.');
      if (response.status === 429) throw new ApiError(429, 'AUTH_RATE_LIMIT', 'Too many account requests. Try again later.');
      throw new ApiError(502, 'ACCOUNT_CREATE_FAILED', 'The sign-in service could not create the account. Check with the owner before retrying.');
    }
    const userId = entityId.safeParse(data?.user?.id ?? data?.id);
    if (!userId.success) throw new ApiError(502, 'ACCOUNT_CREATE_UNKNOWN', 'Account creation was not confirmed. Ask the owner to check before retrying.');
    return userId.data;
  }

  async setPassword(userId: string, password: string) {
    const response = await this.request(`auth/v1/admin/users/${encodeURIComponent(userId)}`, 'PUT', { password });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      if (data?.error_code === 'weak_password' || data?.code === 'weak_password') {
        throw new ApiError(422, 'PASSWORD_REJECTED', 'Choose a password that meets the project password policy.');
      }
      throw new ApiError(502, 'PASSWORD_RESET_FAILED', 'The sign-in service could not confirm the password reset. Wait two minutes before retrying.');
    }
  }

  private async rpc<T = void>(name: string, args = {}): Promise<T> {
    const response = await this.request(`rest/v1/rpc/${name}`, 'POST', { p_actor: this.actor, ...args });
    if (response.status === 204) return undefined as T;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const code = data?.message;
      if (typeof code === 'string' && Object.hasOwn(databaseErrors, code)) {
        const [status, message] = databaseErrors[code as keyof typeof databaseErrors];
        throw new ApiError(status, code, message);
      }
      throw new ApiError(502, 'ACCOUNTS_DATABASE_FAILED', 'Team data could not be loaded or saved. Check the database migration and try again.');
    }
    return data as T;
  }

  private request(path: string, method: string, body: object) {
    const headers = serverHeaders(this.config.secretKey);
    if (path.startsWith('auth/v1/admin/')) headers.Authorization = `Bearer ${this.config.secretKey}`;
    return supabaseFetch(new URL(`${this.config.url}/${path}`), {
      method, headers, body: JSON.stringify(body),
    });
  }
}
