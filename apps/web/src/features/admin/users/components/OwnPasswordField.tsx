import { useTranslation } from 'react-i18next';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';

interface OwnPasswordFieldProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  /** The form was submitted: an empty field is now an error. */
  touched: boolean;
  disabled: boolean;
  /** Why it is asked here; the default speaks about admin accounts. */
  help?: string;
  /** Id of a text to read together with the field. */
  describedBy?: string;
  autoFocus?: boolean;
}

/** ADR-062 K5 — whatever touches an admin account asks the CALLER's own password. */
export function OwnPasswordField({ id, value, onChange, touched, disabled, help, describedBy, autoFocus = false }: OwnPasswordFieldProps): JSX.Element {
  const { t } = useTranslation();
  const invalid = touched && value === '';
  return (
    <div>
      <Label htmlFor={id} className="mb-1.5 block">
        {t('admin.users.ownPassword.label')}
      </Label>
      <Input
        id={id}
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // NOT `current-password`: the till's browser would fill in the saved password by
        // itself, and the question would protect nothing.
        autoComplete="new-password"
        aria-invalid={invalid}
        aria-describedby={describedBy === undefined ? `${id}-help` : `${describedBy} ${id}-help`}
        autoFocus={autoFocus}
        disabled={disabled}
      />
      <p
        id={`${id}-help`}
        role={invalid ? 'alert' : undefined}
        className={`mt-1 text-[12px] ${invalid ? 'text-destructive' : ''}`}
        style={invalid ? undefined : { color: 'var(--v3-text-muted)' }}
      >
        {invalid ? t('admin.users.errors.passwordRequired') : (help ?? t('admin.users.ownPassword.help'))}
      </p>
    </div>
  );
}
