import { z } from 'zod/mini';

export const entityId = z.uuid();
export const membershipRole = z.enum(['player', 'coach', 'elevated_coach']);
export const password = z.string().check(z.minLength(8), z.maxLength(72),
  z.refine((value) => new TextEncoder().encode(value).length <= 72));
const displayName = z.string().check(z.trim(), z.minLength(1), z.maxLength(120));

export const updateProfile = z.strictObject({ displayName });
export const saveCategory = z.strictObject({ name: displayName });
export const createMember = z.strictObject({
  displayName, email: z.email().check(z.maxLength(254)), password, role: z.enum(['player', 'coach']),
});
export const linkMember = z.strictObject({ displayName, userId: entityId });
export const updateMember = z.strictObject({ displayName, role: membershipRole, active: z.boolean() });
export const resetPassword = z.strictObject({ password });

export type MemberUpdate = z.infer<typeof updateMember>;
export type Role = z.infer<typeof membershipRole>;
export type Category = { id: string; name: string };
export type Team = { id: string; name: string; role: Role; categories: Category[] };
export type Account = { userId: string; displayName: string | null; teams: Team[] };
export type Member = MemberUpdate & { id: string; userId: string; categoryIds: string[]; canResetPassword: boolean };
export type RosterPage = { members: Member[]; next: string | null };
