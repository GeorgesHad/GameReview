import { entityId } from '../../../shared/contracts/accounts';
import type { Account, LinkedPlayer, Member, MemberUpdate, NewPlayer } from '../../../shared/contracts/accounts';
import { ApiError } from '../error';
import { serverHeaders, supabaseFetch } from './supabase';
import type { AuthConfig } from './supabase';

const databaseErrors = {
  TEAM_ADMIN_REQUIRED: [403, 'An active administrator of this team is required.'],
  LINK_APPROVAL_REQUIRED: [403, 'Ask the owner to approve linking this user to the team.'],
  PASSWORD_RESET_RESTRICTED: [403, 'This account requires its own password change or owner recovery.'],
  MEMBER_NOT_FOUND: [404, 'This membership was not found in the selected team.'],
  ALREADY_MEMBER: [409, 'This user is already on the roster. Edit their existing membership.'],
  PLAYER_CODE_TAKEN: [409, 'This player code is already assigned in the team.'],
  PLAYER_CODE_IMMUTABLE: [409, 'This member already has a stable player code. Keep that code.'],
  LAST_TEAM_ADMIN: [409, 'Keep at least one active administrator on the team.'],
  PASSWORD_RESET_PENDING: [409, 'A password reset is still in progress. Try again in two minutes.'],
} as const;

export class AccountsRepository {
  constructor(private readonly config: AuthConfig, private readonly actor: string) {}

  me() { return this.rpc<Account>('app_me'); }

  roster(team: string, after: string | null) {
    return this.rpc<Member[]>('app_roster', { p_team: team, p_after: after });
  }

  checkCreation(team: string, playerCode: string) {
    return this.rpc('app_check_player_creation', { p_team: team, p_code: playerCode });
  }

  addPlayer(team: string, userId: string, player: NewPlayer | LinkedPlayer, link: boolean) {
    return this.rpc<string>('app_add_player', { p_team: team, p_user: userId, p_name: player.displayName,
      p_code: player.playerCode, p_shirt: player.shirtNumber, p_link: link });
  }

  updateMember(team: string, id: string, member: MemberUpdate) {
    return this.rpc('app_update_member', { p_team: team, p_member: id, p_name: member.displayName,
      p_code: member.playerCode, p_shirt: member.shirtNumber, p_role: member.role, p_active: member.active });
  }

  beginReset(team: string, member: string) {
    return this.rpc<{ userId: string; lease: string }>('app_begin_password_reset', { p_team: team, p_member: member });
  }

  async finishReset(userId: string, lease: string) {
    const response = await this.request('rest/v1/rpc/app_finish_password_reset', 'POST', { p_user: userId, p_lease: lease });
    if (!response.ok) throw new Error('Password reset lease cleanup failed');
  }

  async createIdentity(email: string, password: string) {
    const response = await this.request('auth/v1/admin/users', 'POST', { email, password, email_confirm: true });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const code = data?.error_code ?? data?.code;
      if (response.status === 409 || code === 'email_exists' || code === 'user_already_exists') {
        throw new ApiError(409, 'ACCOUNT_EXISTS', 'This email already has an account. Ask the owner to approve linking it.');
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
