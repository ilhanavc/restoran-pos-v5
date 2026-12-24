import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { EmailChangeRequestSchema, type EmailChangeRequest } from '@restoran-pos/shared-types';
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

interface EmailChangeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isSubmitting: boolean;
  onConfirm: (values: EmailChangeRequest) => Promise<void>;
}

/** ADR-061 K3.2 — an admin changes their OWN address: own password + emailed link. */
export function EmailChangeDialog({
  open,
  onOpenChange,
  isSubmitting,
  onConfirm,
}: EmailChangeDialogProps): JSX.Element {
  const { t } = useTranslation();
  const [newEmail, setNewEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setNewEmail('');
    setCurrentPassword('');
    setTouched(false);
  }, [open]);

  const { shape } = EmailChangeRequestSchema;
  const emailValid = shape.newEmail.safeParse(newEmail).success;
  const passwordValid = shape.currentPassword.safeParse(currentPassword).success;

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setTouched(true);
    if (emailValid && passwordValid) await onConfirm({ newEmail: newEmail.trim(), currentPassword });
  };

  return (
    <Dialog open={open} onOpenChange={(value) => !isSubmitting && onOpenChange(value)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('admin.users.emailChangeDialog.title')}</DialogTitle>
          <DialogDescription>{t('admin.users.emailChangeDialog.body')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
          <div>
            <Label htmlFor="email-change-new" className="mb-1.5 block">
              {t('admin.users.emailChangeDialog.newEmail')}
            </Label>
            <Input
              id="email-change-new"
              type="email"
              value={newEmail}
              onChange={(event) => setNewEmail(event.target.value)}
              autoComplete="off"
              aria-invalid={touched && !emailValid}
              disabled={isSubmitting}
            />
            {touched && !emailValid && (
              <p role="alert" className="mt-1 text-[12px] text-destructive">
                {t('admin.users.errors.invalidEmail')}
              </p>
            )}
          </div>
          <div>
            <Label htmlFor="email-change-password" className="mb-1.5 block">
              {t('admin.users.emailChangeDialog.currentPassword')}
            </Label>
            <Input
              id="email-change-password"
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              // Not `current-password`: a browser that fills it in defeats the question (K5).
              autoComplete="new-password"
              aria-invalid={touched && !passwordValid}
              disabled={isSubmitting}
            />
            {touched && !passwordValid && (
              <p role="alert" className="mt-1 text-[12px] text-destructive">
                {t('admin.users.errors.passwordRequired')}
              </p>
            )}
          </div>
          <DialogFooter className="mt-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={isSubmitting} className="gap-1.5">
              {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('admin.users.emailChangeDialog.confirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
