import React from 'react';
import { readLocalStorage, writeLocalStorage } from '@/utils/legacy-storage';

export type Mode = 'pro' | 'noob';

interface ModeContextType {
  mode: Mode;
  setMode: (mode: Mode) => void;
  isFirstTime: boolean;
  setIsFirstTime: (isFirstTime: boolean) => void;
  easySetup: boolean;
  setEasySetup: (value: boolean) => void;
  setupLanguage: 'en' | 'pt-BR';
  setSetupLanguage: (value: 'en' | 'pt-BR') => void;
  setupCountry: string;
  setSetupCountry: (value: string) => void;
}

const ModeContext = React.createContext<ModeContextType | undefined>(undefined);

const MODE_STORAGE_KEY = 'aiolivetv-mode';
const FIRST_TIME_KEY = 'aiolivetv-first-time';

export function ModeProvider({ children }: { children: React.ReactNode }) {
  const [easySetup, setEasySetup] = React.useState(false);
  const [setupLanguage, setSetupLanguage] = React.useState<'en' | 'pt-BR'>(
    () =>
      typeof navigator !== 'undefined' && navigator.language.startsWith('pt')
        ? 'pt-BR'
        : 'en'
  );
  const [setupCountry, setSetupCountry] = React.useState('');
  const [mode, setModeState] = React.useState<Mode>(() => {
    if (typeof window !== 'undefined') {
      const savedMode = readLocalStorage(MODE_STORAGE_KEY);
      return (savedMode as Mode) || 'noob';
    }
    return 'noob';
  });

  const [isFirstTime, setIsFirstTimeState] = React.useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return readLocalStorage(FIRST_TIME_KEY) === null;
    }
    return true;
  });

  const setMode = React.useCallback((newMode: Mode) => {
    setModeState(newMode);
    if (typeof window !== 'undefined') {
      writeLocalStorage(MODE_STORAGE_KEY, newMode);
    }
  }, []);

  const setIsFirstTime = React.useCallback((value: boolean) => {
    setIsFirstTimeState(value);
    if (typeof window !== 'undefined' && !value) {
      writeLocalStorage(FIRST_TIME_KEY, 'false');
    }
  }, []);

  return (
    <ModeContext.Provider
      value={{
        mode,
        setMode,
        isFirstTime,
        setIsFirstTime,
        easySetup,
        setEasySetup,
        setupLanguage,
        setSetupLanguage,
        setupCountry,
        setSetupCountry,
      }}
    >
      {children}
    </ModeContext.Provider>
  );
}

export function useMode() {
  const context = React.useContext(ModeContext);
  if (context === undefined) {
    throw new Error('useMode must be used within a ModeProvider');
  }
  return context;
}
