import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isCancel } from 'axios';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import type { TenantExport } from '@restoran-pos/shared-types';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { Button } from '../../components/ui/button';
import { getErrorMessage } from '../../lib/error';
import { OwnPasswordField } from '../admin/users/components/OwnPasswordField';
import { errorCodeOf, useDownloadExport, useRequestExport } from './api';

/** What the password is asked for: a new file, or the bytes of a ready one. */
export type ExportAction = { kind: 'request' } | { kind: 'download'; file: TenantExport };

interface ExportPasswordDialogProps {
  /** null = closed. */
  action: ExportAction | null;
  onClose: () => void;
}

/** ADR-066 K3.5 + Amendment 2 — both steps ask for the admin's own password. */
export function ExportPasswordDialog({ action, onClose }: ExportPasswordDialogProps): JSX.Element {
  const request = useRequestExport();
  const download = useDownloadExport();
  const abort = useRef<AbortController | null>(null);
  const pending = request.isPending || download.isPending;

  // The session ended while the file was coming: on a shared till it must not be
  // saved in front of the next user.
  useEffect(() => () => abort.current?.abort(), []);

  const close = (): void => {
    // A request cannot be taken back; a slow download can be broken off.
    if (request.isPending) return;
    abort.current?.abort();
    onClose();
  };

  return (
    <Dialog open={action !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent
        // A stray click outside would throw away one of the five downloads.
        onInteractOutside={(event) => pending && event.preventDefault()}
      >
        {action !== null && (
          <PasswordForm
            kind={action.kind}
            pending={pending}
            onCancel={close}
            onSubmit={async (currentPassword) => {
              try {
                if (action.kind === 'request') {
                  await request.mutateAsync(currentPassword);
                } else {
                  abort.current = new AbortController();
                  await download.mutateAsync({
                    file: action.file,
                    currentPassword,
                    signal: abort.current.signal,
                  });
                }
              } finally {
                // The password must not stay in the mutation cache.
                request.reset();
                download.reset();
              }
              onClose();
            }}
            onRefused={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function PasswordForm({
  kind,
  pending,
  onCancel,
  onSubmit,
  onRefused,
}: {
  kind: ExportAction['kind'];
  pending: boolean;
  onCancel: () => void;
  onSubmit: (currentPassword: string) => Promise<void>;
  /** The file itself was refused (limit, expired …): the password cannot help. */
  onRefused: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const passwordId = useId();
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const [failures, setFailures] = useState(0);

  useEffect(() => {
    // The field was disabled while sending and lost the focus.
    if (failures > 0) document.getElementById(passwordId)?.focus();
  }, [failures, passwordId]);

  const submit = async (): Promise<void> => {
    setTouched(true);
    if (password === '' || pending) return;
    try {
      await onSubmit(password);
      if (kind === 'download') toast.success(t('accountExport.downloaded'));
    } catch (err) {
      if (isCancel(err)) return;
      toast.error(getErrorMessage(err));
      setPassword('');
      setTouched(false);
      if (errorCodeOf(err)?.startsWith('EXPORT_') === true) onRefused();
      else setFailures((n) => n + 1);
    }
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t(`accountExport.${kind}Dialog.title`)}</DialogTitle>
        <DialogDescription>{t(`accountExport.${kind}Dialog.body`)}</DialogDescription>
      </DialogHeader>
      {kind === 'download' && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
          {t('accountExport.privacyWarning')}
        </p>
      )}
      <OwnPasswordField
        id={passwordId}
        value={password}
        onChange={setPassword}
        touched={touched}
        disabled={pending}
        help={t('accountExport.passwordHelp')}
        autoFocus
      />
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={pending && kind === 'request'}
        >
          {t('common.cancel')}
        </Button>
        <Button type="submit" className="gap-1.5" disabled={pending}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {pending ? t(`accountExport.${kind}Dialog.pending`) : t(`accountExport.${kind}Dialog.submit`)}
        </Button>
      </DialogFooter>
    </form>
  );
}
