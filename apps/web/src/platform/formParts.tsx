import { useEffect, useRef, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';

/** Look of the login page's main button (`AccountLinkViews` itself pulls in the restaurant's session). */
const PRIMARY_CLASS =
  'h-12 w-full bg-gradient-to-r from-amber-500 to-orange-500 text-base font-semibold shadow-md shadow-amber-500/25 transition-all hover:from-amber-600 hover:to-orange-600 disabled:from-amber-300 disabled:to-orange-300 disabled:shadow-none';

export function SubmitButton({ isPending, children }: { isPending: boolean; children: ReactNode }): JSX.Element {
  return (
    <Button type="submit" disabled={isPending} className={PRIMARY_CLASS}>
      {isPending && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
      {children}
    </Button>
  );
}

interface FieldProps {
  id: string;
  label: string;
  type: 'email' | 'password' | 'text' | 'date';
  inputMode?: 'decimal' | 'numeric';
  autoComplete: string;
  value: string;
  onChange: (value: string) => void;
  /** Shown instead of `help` and announced. */
  error?: string | null;
  help?: string;
}

export function Field({ id, label, type, autoComplete, inputMode, value, onChange, error = null, help }: FieldProps): JSX.Element {
  const note = error ?? help;
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={type}
        autoComplete={autoComplete}
        inputMode={inputMode}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={error !== null}
        aria-describedby={note === undefined ? undefined : `${id}-note`}
        className="h-12"
      />
      {note !== undefined && (
        <p
          id={`${id}-note`}
          role={error === null ? undefined : 'alert'}
          className={`text-xs ${error === null ? 'text-muted-foreground' : 'text-destructive'}`}
        >
          {note}
        </p>
      )}
    </div>
  );
}

interface CodeFieldProps {
  value: string;
  onChange: (value: string) => void;
  inputRef: Ref<HTMLInputElement>;
  error: string | null;
  help?: string;
}

/** The 6-digit code; spaces of a pasted code are dropped. */
export function CodeField({ value, onChange, inputRef, error, help }: CodeFieldProps): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <Label htmlFor="code">{t('platform.code.label')}</Label>
      <Input
        id="code"
        ref={inputRef}
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))}
        aria-invalid={error !== null}
        aria-describedby={help === undefined ? 'code-error' : 'code-error code-help'}
        className="h-14 text-center font-mono text-2xl tracking-[0.4em]"
      />
      <p id="code-error" role="alert" className="text-xs text-destructive empty:hidden">
        {error}
      </p>
      {help !== undefined && (
        <p id="code-help" className="text-xs text-muted-foreground">
          {help}
        </p>
      )}
    </div>
  );
}

/** Heading + text + one way on; focus lands on the heading when a step ends. */
export function ResultCard({
  title,
  body,
  action,
  onAction,
}: {
  title: string;
  body: string;
  action: string;
  onAction: () => void;
}): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <div className="flex flex-col items-center text-center">
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-bold tracking-tight text-foreground focus:outline-none">
        {title}
      </h1>
      <p className="mb-6 mt-3 text-sm text-muted-foreground">{body}</p>
      <Button type="button" onClick={onAction} className={PRIMARY_CLASS}>
        {action}
      </Button>
    </div>
  );
}
