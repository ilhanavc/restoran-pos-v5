import { useTranslation } from 'react-i18next';
import { LEGAL_DOCUMENTS, type LegalDocumentKind } from '@restoran-pos/shared-types';
import { currentLegalText } from './legalTexts';

/**
 * ADR-057 — public page showing the current version of one subscriber legal
 * text (terms / privacy notice), linked from the signup consent checkboxes.
 *
 * The body is rendered VERBATIM (`whitespace-pre-wrap`, no markdown rendering):
 * the consent records the SHA-256 of the file's raw bytes, so the screen shows
 * exactly those bytes — a renderer could drop or reshape text (HTML comments,
 * escapes) and the user would accept something other than what they read.
 * Layout follows the existing `/privacy` page.
 */
export default function LegalDocumentPage({ kind }: { kind: LegalDocumentKind }): JSX.Element {
  const { t } = useTranslation();
  const text = currentLegalText(kind);

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-10">
      <article className="mx-auto max-w-3xl rounded-lg bg-white p-6 shadow-sm sm:p-10">
        <header className="border-b border-slate-200 pb-6">
          <h1 className="text-2xl font-bold text-slate-900">{t(`signup.legal.title.${kind}`)}</h1>
          <p className="mt-1 text-sm text-slate-500">
            {t('signup.legal.version', { version: LEGAL_DOCUMENTS[kind].version })}
          </p>
        </header>
        {text === null ? (
          <p role="alert" className="mt-6 text-sm text-destructive">
            {t('signup.legal.missing')}
          </p>
        ) : (
          <div
            data-testid="legal-text"
            className="mt-6 whitespace-pre-wrap break-words text-sm leading-relaxed text-slate-700"
          >
            {text}
          </div>
        )}
      </article>
    </main>
  );
}
