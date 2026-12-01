import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';

export type Theme = 'dark' | 'light';

interface ThemeContextType {
  theme: Theme;
  isLight: boolean;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
}

const STORAGE_KEY = 'chatbot_studio_theme';

const ThemeContext = createContext<ThemeContextType>({
  theme: 'dark',
  isLight: false,
  toggleTheme: () => {},
  setTheme: () => {},
});

const getInitialTheme = (): Theme => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
};

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<Theme>(getInitialTheme);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      // Ignora erro caso localStorage esteja bloqueado
    }
  }, [theme]);

  const applyWithTransition = useCallback((nextTheme: Theme) => {
    const root = document.documentElement;
    root.classList.add('theme-transition');
    setThemeState(nextTheme);
    window.setTimeout(() => {
      root.classList.remove('theme-transition');
    }, 350);
  }, []);

  const toggleTheme = useCallback(() => {
    applyWithTransition(theme === 'dark' ? 'light' : 'dark');
  }, [theme, applyWithTransition]);

  const setTheme = useCallback(
    (nextTheme: Theme) => {
      applyWithTransition(nextTheme);
    },
    [applyWithTransition]
  );

  return (
    <ThemeContext.Provider
      value={{
        theme,
        isLight: theme === 'light',
        toggleTheme,
        setTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => useContext(ThemeContext);
