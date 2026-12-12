import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuthUserSummaryDto } from '@tunesync/shared';

export const DEFAULT_USER_ID = 'default';

export const DEFAULT_ADMIN_USER: AuthUserSummaryDto = {
  id: DEFAULT_USER_ID,
  username: 'admin',
  displayName: 'Admin',
  role: 'admin',
};

const userStorage = new AsyncLocalStorage<AuthUserSummaryDto>();

export function runWithUserContext<T>(user: AuthUserSummaryDto, fn: () => T): T {
  return userStorage.run(user, fn);
}

export function enterUserContext(user: AuthUserSummaryDto): void {
  userStorage.enterWith(user);
}

export function hasActiveRequestUserContext(): boolean {
  return userStorage.getStore() !== undefined;
}

export function getCurrentUser(): AuthUserSummaryDto {
  return userStorage.getStore() ?? DEFAULT_ADMIN_USER;
}

export function getCurrentUserId(): string {
  return userStorage.getStore()?.id ?? DEFAULT_USER_ID;
}

export function isCurrentUserAdmin(): boolean {
  return (userStorage.getStore()?.role ?? 'admin') === 'admin';
}
