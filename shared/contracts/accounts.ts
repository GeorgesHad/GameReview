import { z } from 'zod/mini';

export const entityId = z.uuid();
export const membershipRole = z.enum(['admin', 'player']);
export const password = z.string().check(z.minLength(8), z.maxLength(72),
  z.refine((value) => new TextEncoder().encode(value).length <= 72));
const displayName = z.string().check(z.trim(), z.minLength(1), z.maxLength(120));
const playerCode = z.string().check(z.regex(/^(?!ALL$)[A-Z0-9_-]{1,32}$/));
const shirtNumber = z.nullable(z.int().check(z.minimum(0), z.maximum(999)));
const playerFields = { displayName, playerCode, shirtNumber };

export const createPlayer = z.strictObject({
  ...playerFields, email: z.email().check(z.maxLength(254)), password,
});
export const linkPlayer = z.strictObject({ ...playerFields, userId: entityId });
export const updateMember = z.strictObject({
  displayName, playerCode: z.nullable(playerCode), shirtNumber, role: membershipRole, active: z.boolean(),
}).check(z.refine((member) => member.role === 'admin' || member.playerCode !== null));
export const resetPassword = z.strictObject({ password });

export type NewPlayer = z.infer<typeof createPlayer>;
export type LinkedPlayer = z.infer<typeof linkPlayer>;
export type MemberUpdate = z.infer<typeof updateMember>;
export type Role = z.infer<typeof membershipRole>;
export type Team = { id: string; name: string; role: Role };
export type Account = { userId: string; displayName: string | null; teams: Team[] };
export type Member = MemberUpdate & { id: string; userId: string; canResetPassword: boolean };
export type RosterPage = { members: Member[]; next: string | null };
