import { z } from 'zod/mini';

export const entityId = z.uuid();
export const membershipRole = z.enum(['player', 'coach', 'admin']);
export const username = z.string().check(z.trim(), z.toLowerCase(), z.regex(/^[a-z0-9][a-z0-9_-]{2,47}$/));
export const minimumPasswordLength = 6;
export const password = z.string().check(z.refine((value) => [...value].length >= minimumPasswordLength && new TextEncoder().encode(value).length <= 72));
const displayName = z.string().check(z.trim(), z.minLength(1), z.maxLength(120));
const search = z.string().check(z.trim(), z.maxLength(120));

export const signIn = z.strictObject({ username, password: z.string().check(z.minLength(1), z.maxLength(512)) });
export const updateProfile = z.strictObject({ displayName });
export const saveCategory = z.strictObject({ name: displayName });
export const createMember = z.strictObject({ displayName, username, password, role: z.enum(['player', 'coach']) });
export const linkMember = z.strictObject({ displayName, userId: entityId });
export const updateMember = z.strictObject({ displayName, role: membershipRole, active: z.boolean() });
export const resetPassword = z.strictObject({ password });
export const assignPlayer = z.strictObject({ memberId: entityId });
export const rosterSearch = z.strictObject({ q: z.optional(search), after: z.optional(entityId) });
export const directorySearch = z.strictObject({
  q: z.optional(search), after: z.optional(entityId), role: z.optional(membershipRole), category: z.optional(z.union([entityId, z.literal('unassigned')])),
  status: z.optional(z.enum(['active', 'inactive'])),
});

const categoryIds = z.array(entityId).check(z.maxLength(50));
export const changeMemberCategories = z.strictObject({ add: categoryIds, remove: categoryIds })
  .check(z.refine(({ add, remove }) => add.length + remove.length > 0 &&
    new Set([...add, ...remove].map((id) => id.toLowerCase())).size === add.length + remove.length));

export type MemberUpdate = z.infer<typeof updateMember>;
export type Role = z.infer<typeof membershipRole>;
export type CategoryDependencies = { players: number; coaches: number; matches: number; pendingUploads: number; pendingCleanup: number };
export type Category = { id: string; name: string };
export type Team = { id: string; name: string; role: Role; categories: Category[] };
export type AccountIdentity = { userId: string; username: string | null; displayName: string | null; teams: Team[] };
export type Account = AccountIdentity & { videoLabTeamId: string | null };
export type PlayerOption = { id: string; displayName: string; username: string | null };
export type Member = PlayerOption & MemberUpdate & { userId: string; categoryIds: string[]; canResetPassword: boolean };
export type Page<T> = { members: T[]; next: string | null };
export type RosterPage = Page<Member>;
export type PasswordSession = { access_token: string; refresh_token: string };

export const maxBulkPlayers = 30;
const bulkCategories = z.array(entityId).check(z.minLength(1), z.maxLength(12));
export const bulkPlayerNames = z.strictObject({
  categoryIds: bulkCategories, usernames: z.array(username).check(z.minLength(1), z.maxLength(maxBulkPlayers)),
});
export const bulkPlayer = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), categoryIds: bulkCategories, attemptId: entityId, ...createMember.shape, role: z.literal('player') }),
  z.strictObject({ action: z.literal('assign'), categoryIds: bulkCategories, username }),
]);
export type BulkNameStatus = 'available' | 'existing' | 'taken';
export type BulkPlayerResult = { id: string; credentialsConfirmed?: boolean };
