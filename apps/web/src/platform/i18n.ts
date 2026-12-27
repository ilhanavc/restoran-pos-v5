import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import platformTexts from '../i18n/locales/platform.tr.json';
import { audit, auth, common, error } from '../i18n/locales/tr.json';

/**
 * Texts of the platform page (ADR-065 K4.1): its own file plus the shared groups it
 * uses. Kept apart from `../i18n/init` so that neither build carries the other's texts.
 */
void i18n.use(initReactI18next).init({
  resources: { tr: { translation: { ...platformTexts, audit, auth, common, error } } },
  lng: 'tr',
  fallbackLng: 'tr',
  interpolation: { escapeValue: false },
  returnNull: false,
});

export default i18n;
