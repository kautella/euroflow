import { createContext, useContext } from 'react';
import type { Identity } from './client';

type Connection = {
  identity: Identity;
  connected: boolean;
  lastResponse: string;
  check: () => Promise<unknown>;
  run: <T>(action: () => Promise<T>) => Promise<T>;
  signOut: () => Promise<void>;
  notifyFailure: (failure: unknown) => void;
};

export const ConnectionContext = createContext<Connection | null>(null);

export function useConnection() {
  const connection = useContext(ConnectionContext);
  if (!connection) throw new Error('Authenticated shell required');
  return connection;
}
