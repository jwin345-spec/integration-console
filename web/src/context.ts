import { createContext, useContext } from 'react';
import type { User } from '../../src/shared/types';
import { type Api, httpApi } from './api';

export const ApiContext = createContext<Api>(httpApi);
export const useApi = (): Api => useContext(ApiContext);

export const UserContext = createContext<User | null>(null);
export const useUser = (): User | null => useContext(UserContext);

const RANK = { viewer: 0, support: 1, admin: 2 } as const;
export const atLeast = (user: User | null, role: keyof typeof RANK): boolean =>
  user !== null && RANK[user.role] >= RANK[role];
