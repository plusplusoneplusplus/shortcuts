import { createContext } from 'react';

/** Notifies a narrow Git host when a list selection opens its detail. */
export const GitNavigatorOpenDetailContext = createContext<(() => void) | null>(null);
