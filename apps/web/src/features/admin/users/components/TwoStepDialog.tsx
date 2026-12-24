import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../../components/ui/dialog';
import { Button } from '../../../../components/ui/button';
import { Input } from '../../../../components/ui/input';
import { Label } from '../../../../components/ui/label';
import { digitsOf } from '../../../auth/LoginCodeStep';
import { useTwoStepDisable, useTwoStepEnable, useTwoStepRequest, type ApiUser } from '../api';
import { OwnPasswordField } from './OwnPasswordField';

interface TwoStepDialogProps {
  /** Mounted only while open, so it always starts empty. */
  user: ApiUser;
  isSelf: boolean;
  /** Nobody else could switch it off if this mailbox is lost (K3). */
  isOnlyAdmin: boolean;
  describeError: (error: unknown, fallback: string) => string;
  onClose: () => void;
  onDone: (enabled: boolean) => void;
}

/**
 * ADR-062 K1 — switches two-step sign-in on (own account: a mailed code proves the
 * mailbox works) or off (own password; also for another admin who lost the mailbox).
 */
export function TwoStepDialog({
  user,
  isSelf,
  isOnlyAdmin,
  describeError,
  onClose,
  onDone,
}: TwoStepDialogProps): JSX.Element {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  /** Kept here: a failed resend must not throw the person back to the first step. */
  const [challenge, setChallenge] = useState<string | null>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const request = useTwoStepRequest();
  const enable = useTwoStepEnable();
  const disable = useTwoStepDisable();
  const isOn = user.twoStepEnabled;
  const busy = request.isPending || enable.isPending || disable.isPending;
  const error = enable.error ?? disable.error ?? request.error;

  // The field is disabled while a request runs, which drops the focus.
  useEffect(() => {
    if (!busy) codeInput.current?.focus();
  }, [busy, challenge]);

  const sendCode = (): void => {
    setCode('');
    enable.reset();
    request.mutate(undefined, { onSuccess: (data) => setChallenge(data.challenge) });
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (isOn) {
      if (password !== '') {
        disable.mutate({ id: user.id, currentPassword: password }, { onSuccess: () => onDone(false) });
      }
    } else if (challenge === null) {
      sendCode();
    } else if (code.length === 6) {
      enable.mutate({ challenge, code }, { onSuccess: () => onDone(true), onError: () => setCode('') });
    }
  };

  const texts = isOn
    ? {
        title: t('admin.users.twoStep.disableTitle'),
        body: isSelf ? t('admin.users.twoStep.disableBody') : t('admin.users.twoStep.disableOtherBody', { name: user.name }),
        submit: t('admin.users.twoStep.disable'),
      }
    : challenge === null
      ? {
          title: t('admin.users.twoStep.enableTitle'),
          body: t('admin.users.twoStep.enableBody', { email: user.email }),
          submit: t('admin.users.twoStep.sendCode'),
        }
      : {
          title: t('admin.users.twoStep.enableTitle'),
          body: t('admin.users.twoStep.codeBody', { email: user.email }),
          submit: t('admin.users.twoStep.enable'),
        };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{texts.title}</DialogTitle>
          <DialogDescription>{texts.body}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
          {!isOn && challenge === null && isOnlyAdmin && (
            <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {t('admin.users.twoStep.onlyAdminWarning')}
            </p>
          )}
          {!isOn && challenge !== null && (
            <div>
              <Label htmlFor="two-step-code" className="mb-1.5 block">
                {t('auth.loginCode.label')}
              </Label>
              <Input
                id="two-step-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                ref={codeInput}
                value={code}
                onChange={(event) => setCode(digitsOf(event.target.value))}
                disabled={busy}
                className="font-mono text-lg tracking-[0.3em]"
              />
            </div>
          )}
          {isOn && (
            <OwnPasswordField
              id="two-step-password"
              value={password}
              onChange={setPassword}
              touched={touched}
              disabled={busy}
            />
          )}
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {describeError(error, t('admin.users.errors.twoStepFailed'))}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              {t('common.cancel')}
            </Button>
            {!isOn && challenge !== null && (
              <Button type="button" variant="outline" onClick={sendCode} disabled={busy}>
                {t('auth.loginCode.resend')}
              </Button>
            )}
            <Button
              type="submit"
              disabled={busy || (!isOn && challenge !== null && code.length !== 6)}
              className="gap-1.5"
            >
              {busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}
              {texts.submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
