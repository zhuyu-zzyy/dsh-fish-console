// Stable serialized field order is part of the .fishmemory evidence signature.
export const grantScope = (profile, row) => ({ profile, kind: row.kind, roleId: row.roleId,
  principalId: row.principalId, audience: row.kind === 'companion' ? 'private' : 'project', spaceId: row.spaceId });
