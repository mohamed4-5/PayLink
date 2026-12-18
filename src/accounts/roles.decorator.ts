import { SetMetadata } from '@nestjs/common';
import type { AccountRole } from './accounts.types.js';

export const ROLES_KEY = 'roles';

export const Roles = (...roles: AccountRole[]) =>
  SetMetadata(ROLES_KEY, roles);