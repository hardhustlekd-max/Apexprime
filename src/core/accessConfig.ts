export const ACCOUNT_MANAGEMENT_ENABLED = false;
export const PUBLIC_ACCESS_MODE = !ACCOUNT_MANAGEMENT_ENABLED;

export const PUBLIC_WORKSPACE_USER = {
  id: 'public-workspace',
  email: 'public@workspace.local',
  name: 'Public Workspace',
  role: 'admin',
  banned: false,
  emailVerified: true,
} as const;
