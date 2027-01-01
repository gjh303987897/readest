'use client';

import '@/utils/polyfill';
import i18n from '@/i18n/i18n';
import { useEffect } from 'react';
import { IconContext } from 'react-icons';

import { AuthProvider, useAuth } from '@/context/AuthContext';
import { DropdownProvider } from '@/context/DropdownContext';
import { SyncProvider } from '@/context/SyncContext';
import { useEnv } from '@/context/EnvContext';
import { initSystemThemeListener, loadDataTheme } from '@/store/themeStore';
import { initializePrivacyStore, usePrivacyStore } from '@/store/privacyStore';
import { useReadingStatsStore } from '@/store/readingStatsStore';
import { useSyncKeyStore } from '@/store/syncKeyStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useSettingsStore } from '@/store/settingsStore';
import { revokeAllHiddenCoverBlobUrls } from '@/services/vaultLocal';
import { flushPendingEncryptedLibraryPush, hydrateVaultOnUnlock } from '@/services/vaultMigration';
import CloudEncryptionDialog from '@/components/CloudEncryptionDialog';
import { useSafeAreaInsets } from '@/hooks/useSafeAreaInsets';
import { useSettingsSync } from '@/hooks/useSettingsSync';
import { usePrivacySync } from '@/hooks/usePrivacySync';
import { useDefaultIconSize } from '@/hooks/useResponsiveSize';
import { useEinkMode } from '@/hooks/useEinkMode';
import { useMacOSAppearance } from '@/hooks/useMacOSAppearance';
import { getLocale } from '@/utils/misc';
import { getDirFromUILanguage } from '@/utils/rtl';
import { getAndroidPatchedViewportContent } from '@/utils/viewport';
import { eventDispatcher } from '@/utils/event';
import { navigationStack } from '@/utils/navigationStack';

const PrivacySyncBridge = () => {
  usePrivacySync();
  return null;
};

const SyncKeyBridge = () => {
  const { user } = useAuth();
  const { appService } = useEnv();

  useEffect(() => {
    if (!user?.id) {
      useSyncKeyStore.getState().clearForLogout();
      return;
    }
    void useSyncKeyStore.getState().initForUser(user.id);
  }, [user?.id]);

  useEffect(() => {
    const unsubscribe = useSyncKeyStore.subscribe((state, previous) => {
      const unlockedNow =
        state.status === 'unlocked' &&
        Boolean(state.syncKey) &&
        (previous.status !== 'unlocked' || previous.syncKey !== state.syncKey);
      if (unlockedNow && appService && user) {
        void hydrateVaultOnUnlock(appService, true).then(() =>
          flushPendingEncryptedLibraryPush(appService),
        );
        void useReadingStatsStore
          .getState()
          .hydrateOnKeyUnlock()
          .then(() => useReadingStatsStore.getState().syncWithCloud());
      }
    });
    return () => unsubscribe();
  }, [appService, user]);

  return <CloudEncryptionDialog />;
};

const Providers = ({ children }: { children: React.ReactNode }) => {
  const { envConfig, appService } = useEnv();
  const { applyUILanguage } = useSettingsStore();
  const { applyEinkMode } = useEinkMode();
  const iconSize = useDefaultIconSize();

  useSafeAreaInsets();
  useSettingsSync();
  useMacOSAppearance();

  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') return;
    // Public locale files do not participate in Next.js Fast Refresh.
    const refreshTranslations = () => {
      if (i18n.isInitialized) void i18n.reloadResources(i18n.languages);
    };
    refreshTranslations();
    window.addEventListener('focus', refreshTranslations);
    return () => window.removeEventListener('focus', refreshTranslations);
  }, []);

  useEffect(() => {
    const cleanupPrivacyStore = initializePrivacyStore();
    const unsubscribe = usePrivacyStore.subscribe((state, previous) => {
      const vaultUnlocked =
        state.isUnlocked && !!state.vaultKey && (!previous.isUnlocked || !previous.vaultKey);
      if (vaultUnlocked && appService) {
        const isLoggedIn =
          typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('token'));
        void hydrateVaultOnUnlock(appService, isLoggedIn).then(() => {
          if (isLoggedIn) return flushPendingEncryptedLibraryPush(appService);
          return 0;
        });
        void useReadingStatsStore.getState().hydrateOnKeyUnlock();
      }

      const cloudLockActivated = state.isCloudUnlockRequired && !previous.isCloudUnlockRequired;
      const privacyModeLocked = !state.isUnlocked && previous.isUnlocked;
      if (!cloudLockActivated && !privacyModeLocked) return;
      const hiddenHashes = new Set([...previous.hiddenBookHashes, ...state.hiddenBookHashes]);
      useSyncKeyStore.getState().clearMemorySecrets();
      useReadingStatsStore.getState().purgeHiddenFromMemory(hiddenHashes);
      revokeAllHiddenCoverBlobUrls();
      if (cloudLockActivated) {
        useBookDataStore.setState({ booksData: {} });
        useSidebarStore.setState({ searchNavStates: {}, searchStatuses: {} });
        return;
      }
      hiddenHashes.forEach((hash) => useBookDataStore.getState().clearBookData(hash));
      useSidebarStore.setState((sidebarState) => ({
        searchNavStates: Object.fromEntries(
          Object.entries(sidebarState.searchNavStates).filter(
            ([bookKey]) => !hiddenHashes.has(bookKey.split('-')[0]!),
          ),
        ),
        searchStatuses: Object.fromEntries(
          Object.entries(sidebarState.searchStatuses).filter(
            ([bookKey]) => !hiddenHashes.has(bookKey.split('-')[0]!),
          ),
        ),
      }));
    });
    return () => {
      unsubscribe();
      cleanupPrivacyStore();
    };
  }, [appService]);

  useEffect(() => {
    const handleLanguageChanged = (language: string) => {
      document.documentElement.lang = language;
      document.documentElement.classList.toggle('ui-rtl', getDirFromUILanguage() === 'rtl');
    };
    handleLanguageChanged(getLocale());
    i18n.on('languageChanged', handleLanguageChanged);
    return () => i18n.off('languageChanged', handleLanguageChanged);
  }, []);

  useEffect(() => {
    loadDataTheme();
    if (!appService) return;
    initSystemThemeListener(appService);
    void appService.loadSettings().then((settings) => {
      applyUILanguage(settings.globalViewSettings.uiLanguage);
      applyEinkMode(!!settings.globalViewSettings.isEink);
    });
  }, [envConfig, appService, applyUILanguage, applyEinkMode]);

  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const updated = getAndroidPatchedViewportContent(navigator.userAgent, meta.content);
    if (updated) meta.content = updated;
  }, []);

  // Set up global back button handler for Android
  useEffect(() => {
    if (!appService?.isAndroidApp) return;

    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail.keyName === 'Back') {
        // Try navigation stack first
        const handled = navigationStack.handleBack();
        if (handled) {
          event.preventDefault();
          event.stopPropagation();
        }
        // If not handled, allow default behavior (app exit)
      }
    };

    eventDispatcher.on('native-key-down', handleNativeKeyDown);
    return () => {
      eventDispatcher.off('native-key-down', handleNativeKeyDown);
    };
  }, [appService?.isAndroidApp]);

  if (!appService) return null;

  return (
    <AuthProvider>
      <PrivacySyncBridge />
      <SyncKeyBridge />
      <IconContext.Provider value={{ size: `${iconSize}px` }}>
        <SyncProvider>
          <DropdownProvider>{children}</DropdownProvider>
        </SyncProvider>
      </IconContext.Provider>
    </AuthProvider>
  );
};

export default Providers;
