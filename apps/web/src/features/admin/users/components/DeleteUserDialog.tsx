import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '../../../../components/ui/dialog';
import { Button } from '../../../../components/ui/button';
import { OwnPasswordField } from './OwnPasswordField';

interface DeleteUserDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  userLabel: string;
  /** ADR-062 K5 — the target is another admin. */
  needsOwnPassword: boolean;
  onConfirm: (currentPassword?: string) => Promise<void>;
  isDeleting: boolean;
}

/**
 * Kullanıcı silme onayı (KALICI: satır kaldırılır, geçmiş kayıtlardaki ad kalır). Backend rate-limit 10/dakika/IP.
 * Kendi kullanıcısı + son admin korumaları backend tarafında.
 */
export function DeleteUserDialog({
  open,
  onOpenChange,
  userLabel,
  needsOwnPassword,
  onConfirm,
  isDeleting,
}: DeleteUserDialogProps) {
  const { t } = useTranslation();
  const [ownPassword, setOwnPassword] = useState('');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setOwnPassword('');
    setTouched(false);
  }, [open]);

  const handleConfirm = (event: FormEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (needsOwnPassword && ownPassword === '') return;
    void onConfirm(needsOwnPassword ? ownPassword : undefined);
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !isDeleting && onOpenChange(v)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('admin.users.deleteDialog.title')}</DialogTitle>
          <DialogDescription>
            {t('admin.users.deleteDialog.body', { name: userLabel })}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleConfirm} noValidate className="flex flex-col gap-4">
          {needsOwnPassword && (
            <OwnPasswordField
              id="delete-own-password"
              value={ownPassword}
              onChange={setOwnPassword}
              touched={touched}
              disabled={isDeleting}
            />
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isDeleting}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={isDeleting}
              style={{ background: 'var(--v3-danger, #dc2626)', color: '#fff' }}
            >
              {t('admin.users.deleteDialog.confirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
