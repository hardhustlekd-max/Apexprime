import type { AuthUser } from './auth.js';

function readEnvFlag(key: string, defaultValue: boolean): boolean {
  try {
    const envObj = typeof process !== 'undefined' && process?.env ? process.env : undefined;
    const raw = envObj?.[key];
    if (raw === undefined || raw === '') return defaultValue;
    const normalized = String(raw).trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'yes';
  } catch {
    return defaultValue;
  }
}

export const PUBLIC_ACCESS_MODE = readEnvFlag('PUBLIC_ACCESS_MODE', true);

export const ACCOUNT_MANAGEMENT_ENABLED = readEnvFlag('ACCOUNT_MANAGEMENT_ENABLED', false);

export const PUBLIC_WORKSPACE_USER: AuthUser = {
  id: 'public_workspace',
  email: 'public@workspace.local',
  name: 'Public Workspace',
  role: 'admin',
  emailVerified: true,
};
