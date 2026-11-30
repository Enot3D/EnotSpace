const legacyKeys = ['enotspace_data_v2', 'telegram_notifications_sent'];

export function clearLegacyCache() {
  for (const key of legacyKeys) {
    try {
      window.localStorage.removeItem(key);
      window.sessionStorage.removeItem(key);
    } catch {
      // Browser storage can be disabled.
    }
  }
}
