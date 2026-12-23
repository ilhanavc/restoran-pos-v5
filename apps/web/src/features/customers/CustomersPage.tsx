import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Download, Loader2, Pencil, Plus, Search, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { isAxiosError } from 'axios';
import { getErrorMessage } from '../../lib/error';
import type { CustomerExportRow } from '@restoran-pos/shared-types';
import { AppShell } from '../../components/layout/AppShell';
import { PageHeader } from '../../components/layout/PageHeader';
import { ErrorState } from '../../components/ErrorState';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { formatTrPhone } from '../../lib/phone';
import {
  fetchAllCustomerIds,
  useBulkDelete,
  useCustomerList,
  useExportCustomers,
  useSearchCustomers,
  useCreateCustomer,
  useUpdateCustomer,
} from './api/customers';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import {
  NewCustomerDrawer,
  type NewCustomerDrawerSubmit,
} from './components/NewCustomerDrawer';
import { ImportDrawer } from './components/ImportDrawer';
import { EditCustomerNameDialog } from './components/EditCustomerNameDialog';

interface ListItem {
  id: string;
  fullName: string;
  phones: { normalizedPhone: string; isPrimary: boolean }[];
  totalOrders: number;
  isBlacklisted: boolean;
}

/**
 * Müşteri liste sayfası — v3 paritesi (kart layout + avatar pill + load more).
 *
 * Davranış:
 * - search varsa → /customers/search (debounced 300ms)
 * - search yoksa → /customers?page=N (50/sayfa, "Daha Fazla" sonraki sayfayı çekip listeyi büyütür)
 * - Header sağ: Dışa Aktar / Excel'den İçe Aktar / Yeni Müşteri
 *
 * Query params: ?new=1, ?phone=05XX (Caller ID).
 */
export default function CustomersPage(): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [accumulated, setAccumulated] = useState<ListItem[]>([]);
  // PR-8c-3d — toplu seçim (HARD DELETE).
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<{
    id: string;
    fullName: string;
  } | null>(null);

  const initialPhoneFromUrl = searchParams.get('phone') ?? undefined;
  const newFlag = searchParams.get('new') === '1';

  useEffect(() => {
    if (newFlag) setDrawerOpen(true);
  }, [newFlag]);

  // Debounce 300ms.
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(handle);
  }, [search]);

  // search değiştiğinde liste sıfırlansın
  // Audit N-31: seçim de sıfırlanır — görünmeyen bir satır seçili kalıp
  // geri alınamaz toplu silmeye girmesin.
  useEffect(() => {
    setPage(1);
    setAccumulated([]);
    setSelectedIds(new Set());
  }, [debouncedSearch]);

  const searchActive = debouncedSearch.length > 0;

  const searchQuery = useSearchCustomers(debouncedSearch, 50);
  const listQuery = useCustomerList(searchActive ? 1 : page, 50);
  const exportMutation = useExportCustomers();
  const createCustomer = useCreateCustomer();
  const bulkDelete = useBulkDelete();
  const updateCustomer = useUpdateCustomer();

  // Page query başarıyla geldiğinde accumulated'a ekle (search kapalıysa)
  useEffect(() => {
    if (searchActive) return;
    if (!listQuery.data) return;
    setAccumulated((prev) => {
      // Known rows are replaced, not skipped: a refetch after an edit must show
      // the new name and phone (audit N-130).
      const byId = new Map(prev.map((c) => [c.id, c]));
      for (const c of listQuery.data.customers) byId.set(c.id, c);
      return [...byId.values()];
    });
  }, [listQuery.data, searchActive]);

  // W9-A-03 (Nielsen #9): ilk sayfa hatası full-ekran ErrorState ile gösterilir
  // (showError, length===0). Ama elde veri varken (accumulated>0) "Daha Fazla"
  // ile çekilen sonraki sayfa başarısız olursa showError tetiklenmez → sessiz
  // kalmasın: toast ile bildir. errorUpdatedAt her yeni hata olayında değişir.
  useEffect(() => {
    if (searchActive) return;
    if (listQuery.isError && accumulated.length > 0) {
      toast.error(t('customers.loadFailed'));
    }
  }, [listQuery.isError, listQuery.errorUpdatedAt, searchActive]);

  const customers: ListItem[] = useMemo(() => {
    if (searchActive) return searchQuery.data?.customers ?? [];
    return accumulated;
  }, [searchActive, searchQuery.data, accumulated]);

  const total = searchActive
    ? customers.length
    : (listQuery.data?.total ?? 0);

  const canLoadMore = !searchActive && customers.length < total;

  const extractError = (err: unknown, fallback: string): string => {
    if (isAxiosError(err)) {
      const data = err.response?.data as
        | { error?: { code?: string; message?: string } }
        | undefined;
      const code = data?.error?.code;
      // ADR-055 K7: the shared text carries the trial limit ({{limit}}).
      if (code === 'TRIAL_QUOTA_EXCEEDED') return getErrorMessage(err);
      if (code) {
        const localized = t(`customers.errors.${code}`, { defaultValue: '' });
        if (localized) return localized;
      }
      return data?.error?.message ?? fallback;
    }
    return fallback;
  };

  const handleCreateSubmit = async (values: NewCustomerDrawerSubmit) => {
    setPhoneError(null);
    try {
      const created = await createCustomer.mutateAsync({
        fullName: values.fullName,
        notes: values.notes,
        phones: [{ rawPhone: values.rawPhone, isPrimary: true }],
        addresses: values.address ? [values.address] : [],
      });
      toast.success(t('customers.createSuccess'));
      setDrawerOpen(false);
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      next.delete('phone');
      setSearchParams(next, { replace: true });
      navigate(`/customers/${created.id}`);
    } catch (err) {
      if (isAxiosError(err)) {
        const code = (err.response?.data as { error?: { code?: string } } | undefined)
          ?.error?.code;
        if (code === 'PHONE_ALREADY_EXISTS') {
          setPhoneError(t('customers.errors.PHONE_ALREADY_EXISTS'));
          return;
        }
      }
      toast.error(extractError(err, t('customers.errors.createFailed')));
    }
  };

  const handleCloseDrawer = (open: boolean) => {
    setDrawerOpen(open);
    if (!open) {
      setPhoneError(null);
      const next = new URLSearchParams(searchParams);
      if (next.has('new') || next.has('phone')) {
        next.delete('new');
        next.delete('phone');
        setSearchParams(next, { replace: true });
      }
    }
  };

  const handleExport = async () => {
    try {
      const result = await exportMutation.mutateAsync();
      const csv = buildCsv(result.customers, {
        fullName: t('customers.export.headers.fullName'),
        primaryPhone: t('customers.export.headers.primaryPhone'),
        allPhones: t('customers.export.headers.allPhones'),
        addresses: t('customers.export.headers.addresses'),
        totalOrders: t('customers.export.headers.totalOrders'),
        blacklisted: t('customers.export.headers.blacklisted'),
        createdAt: t('customers.export.headers.createdAt'),
      });
      const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `musteriler-${stamp}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(t('customers.exportSuccess', { count: result.total }));
    } catch (err) {
      toast.error(extractError(err, t('customers.errors.exportFailed')));
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearSelection = () => setSelectedIds(new Set());

  const allVisibleSelected =
    customers.length > 0 && customers.every((c) => selectedIds.has(c.id));

  const [selectingAll, setSelectingAll] = useState(false);

  // Master "Tümünü seç" — tüm tenant müşterilerini seçer (mevcut sayfa değil).
  // Eğer hepsi zaten seçiliyse temizler.
  const toggleSelectAllVisible = async () => {
    if (allVisibleSelected) {
      setSelectedIds(new Set());
      return;
    }
    // Audit N-31: arama açıkken yalnız görünen sonuçlar seçilir; tüm rehberi
    // seçmek yalnız arama yokken (ekran zaten bütün listeyi anlatırken).
    if (searchActive) {
      setSelectedIds(new Set(customers.map((c) => c.id)));
      return;
    }
    setSelectingAll(true);
    try {
      const allIds = await fetchAllCustomerIds();
      setSelectedIds(new Set(allIds));
    } catch {
      toast.error(t('customers.bulkDeleteFailed'));
    } finally {
      setSelectingAll(false);
    }
  };

  const handleBulkDeleteConfirm = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) {
      setConfirmOpen(false);
      return;
    }
    try {
      const result = await bulkDelete.mutateAsync(ids);
      setConfirmOpen(false);
      clearSelection();
      // Liste re-fetch sonrası accumulated'da silinenler kalmasın.
      setAccumulated((prev) => prev.filter((c) => !selectedIds.has(c.id)));
      toast.success(
        t('customers.bulkDeleteSuccess', { count: result.deleted }),
      );
    } catch (err) {
      toast.error(extractError(err, t('customers.bulkDeleteFailed')));
    }
  };

  const handleSaveName = async (fullName: string) => {
    if (!editingCustomer) return;
    try {
      await updateCustomer.mutateAsync({ id: editingCustomer.id, fullName });
      // `accumulated` yalnız EKSİK id'leri birleştirir (satır 101-108) —
      // cache invalidation server query'lerini tazeler ama bu listeyi
      // güncellemez, elle yamalanmazsa isim eski görünmeye devam eder.
      setAccumulated((prev) =>
        prev.map((c) => (c.id === editingCustomer.id ? { ...c, fullName } : c)),
      );
      toast.success(t('customers.editName.success'));
      setEditingCustomer(null);
    } catch (err) {
      toast.error(extractError(err, t('customers.editName.errors.saveFailed')));
    }
  };

  const isLoadingFirstPage =
    !searchActive && listQuery.isLoading && accumulated.length === 0;

  // Empty yalnız BAŞARILI fetch'te gösterilir (isLoading değil) — aksi halde
  // fetch hatasında "Henüz müşteri yok" basılır ve kullanıcı 1469 müşterinin
  // silindiğini sanar (W9-A-03 veri-güven riski).
  const showEmpty =
    !searchActive && listQuery.isSuccess && customers.length === 0;
  const showNoResults =
    searchActive && searchQuery.isSuccess && customers.length === 0;
  // Hata dalı: aktif query'ye (search/list) göre; yalnız elde gösterilecek veri
  // yokken (customers boş) tam-ekran ErrorState — mevcut sayfalar korunur.
  const showError =
    (searchActive ? searchQuery.isError : listQuery.isError) &&
    customers.length === 0;

  return (
    <AppShell>
      <PageHeader
        title={t('customers.title')}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                void handleExport();
              }}
              disabled={exportMutation.isPending}
              className="gap-1.5"
            >
              {exportMutation.isPending ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Upload size={16} />
              )}
              {exportMutation.isPending
                ? t('customers.exporting')
                : t('customers.exportButton')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setImportOpen(true)}
              className="gap-1.5"
            >
              <Download size={16} />
              {t('customers.importButton')}
            </Button>
            <Button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="gap-1.5"
            >
              <Plus size={16} />
              {t('customers.newButton')}
            </Button>
          </>
        }
      />

      <div className="flex-1 min-h-0 overflow-y-auto pt-4 pb-6 pl-6 pr-6">
        <div className="mb-4 relative">
          <Search
            size={16}
            className="absolute left-3 top-1/2 -translate-y-1/2"
            style={{ color: 'var(--v3-text-muted)' }}
          />
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('customers.searchPlaceholder')}
            className="h-10 pl-9"
            aria-label={t('customers.searchPlaceholder')}
          />
        </div>

        {(isLoadingFirstPage || (searchQuery.isFetching && searchActive)) && (
          <div className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t('common.loading')}
          </div>
        )}

        {showEmpty && (
          <div
            className="rounded-md border border-dashed p-12 text-center text-sm"
            style={{
              borderColor: 'var(--v3-border-subtle)',
              color: 'var(--v3-text-muted)',
            }}
          >
            <p className="mb-3">{t('customers.empty')}</p>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDrawerOpen(true)}
            >
              {t('customers.emptyCta')}
            </Button>
          </div>
        )}

        {showNoResults && (
          <div
            className="rounded-md border border-dashed p-12 text-center text-sm"
            style={{
              borderColor: 'var(--v3-border-subtle)',
              color: 'var(--v3-text-muted)',
            }}
          >
            {t('customers.noResults')}
          </div>
        )}

        {showError && (
          <ErrorState
            description={t('customers.loadFailed')}
            onRetry={() => {
              if (searchActive) void searchQuery.refetch();
              else void listQuery.refetch();
            }}
          />
        )}

        {customers.length > 0 && selectedIds.size > 0 && (
          <div
            className="mb-3 flex items-center justify-between rounded-md border px-3 py-2"
            style={{
              borderColor: 'var(--v3-border-subtle)',
              background: '#FFF7ED',
            }}
          >
            <div className="flex items-center gap-3 text-sm">
              <span className="font-medium">
                {t('customers.selectedCount', { count: selectedIds.size })}
              </span>
              <button
                type="button"
                onClick={clearSelection}
                className="text-xs underline"
                style={{ color: 'var(--v3-text-secondary)' }}
              >
                {t('customers.clearSelection')}
              </button>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => setConfirmOpen(true)}
              disabled={bulkDelete.isPending}
              className="gap-1.5"
            >
              {bulkDelete.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {t('customers.deleteSelected')}
            </Button>
          </div>
        )}

        {customers.length > 0 && (
          <div className="space-y-2">
            {customers.length > 0 && (
              <label className="flex cursor-pointer items-center gap-2 px-2 pb-1 text-xs"
                style={{ color: 'var(--v3-text-muted)' }}>
                <input
                  type="checkbox"
                  checked={allVisibleSelected}
                  onChange={toggleSelectAllVisible}
                  className="h-4 w-4 cursor-pointer accent-orange-500"
                  aria-label={t('customers.selectAll')}
                />
                <span>{t('customers.selectAll')}</span>
              </label>
            )}
            {customers.map((c) => {
              const primaryPhone =
                c.phones.find((p) => p.isPrimary) ?? c.phones[0];
              const isSelected = selectedIds.has(c.id);
              return (
                <div
                  key={c.id}
                  className="grid w-full grid-cols-[auto_auto_1fr_auto_auto] items-center gap-3 rounded-md border bg-white px-4 py-3 text-left text-sm transition-colors hover:bg-stone-50/40"
                  style={{
                    borderColor: isSelected
                      ? '#F97316'
                      : 'var(--v3-border-subtle)',
                    borderLeft: c.isBlacklisted
                      ? '4px solid #DC2626'
                      : undefined,
                    background: isSelected ? '#FFF7ED' : undefined,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={(e) => {
                      e.stopPropagation();
                      toggleSelect(c.id);
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className="h-5 w-5 cursor-pointer accent-orange-500"
                    aria-label={t('customers.selectCustomer', { name: c.fullName })}
                  />
                  <button
                    type="button"
                    onClick={() => navigate(`/customers/${c.id}`)}
                    className="contents text-left focus-visible:outline-none"
                  >
                    <CustomerAvatar name={c.fullName} />
                    <div className="min-w-0">
                      <div className="font-bold text-[15px] truncate">
                        {c.fullName}
                      </div>
                      <div
                        className="mt-0.5 text-[13px] tabular-nums"
                        style={{ color: 'var(--v3-text-secondary)' }}
                      >
                        {primaryPhone
                          ? formatTrPhone(primaryPhone.normalizedPhone)
                          : ''}
                      </div>
                    </div>
                    <div
                      className="text-[12px] whitespace-nowrap"
                      style={{ color: 'var(--v3-text-muted)' }}
                    >
                      {t('customers.orderCount', { count: c.totalOrders })}
                    </div>
                  </button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      setEditingCustomer({ id: c.id, fullName: c.fullName })
                    }
                    aria-label={t('customers.editName.button')}
                    className="gap-1.5"
                  >
                    <Pencil size={14} />
                    {t('customers.editName.button')}
                  </Button>
                </div>
              );
            })}

            {!searchActive && (
              <div className="flex flex-col items-center gap-2 pt-4">
                <Button
                  type="button"
                  variant="outline"
                  disabled={!canLoadMore || listQuery.isFetching}
                  onClick={() => setPage((p) => p + 1)}
                  className="gap-2"
                >
                  {listQuery.isFetching && (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  )}
                  {t('customers.loadMore')}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {t('customers.countSuffix', {
                    shown: customers.length,
                    total,
                  })}
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      <NewCustomerDrawer
        open={drawerOpen}
        onOpenChange={handleCloseDrawer}
        initialPhone={initialPhoneFromUrl}
        isSubmitting={createCustomer.isPending}
        phoneError={phoneError}
        onSubmit={handleCreateSubmit}
      />

      <ImportDrawer open={importOpen} onOpenChange={setImportOpen} />

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('customers.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('customers.deleteConfirmBody', { count: selectedIds.size })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmOpen(false)}
              disabled={bulkDelete.isPending}
            >
              {t('customers.deleteConfirmCancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                void handleBulkDeleteConfirm();
              }}
              disabled={bulkDelete.isPending}
              className="gap-1.5"
            >
              {bulkDelete.isPending && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {t('customers.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <EditCustomerNameDialog
        customer={editingCustomer}
        onOpenChange={(v) => !v && setEditingCustomer(null)}
        isSaving={updateCustomer.isPending}
        onSave={(fullName) => {
          void handleSaveName(fullName);
        }}
      />
    </AppShell>
  );
}

/**
 * v3 paritesi: 56x56 yuvarlak avatar, mor tema. İsim boşsa "0" harfi.
 */
function CustomerAvatar({ name }: { name: string }): JSX.Element {
  const trimmed = name.trim();
  const initial = trimmed.length > 0 ? trimmed[0]!.toLocaleUpperCase('tr-TR') : '0';
  return (
    <div
      style={{
        width: 56,
        height: 56,
        borderRadius: '50%',
        background: '#EEEAFE',
        color: '#6C63FF',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 22,
        fontWeight: 700,
        flexShrink: 0,
      }}
      aria-hidden="true"
    >
      {initial}
    </div>
  );
}

/**
 * Basit CSV serializer — kaçış: çift tırnak iki katlanır, virgül/satırsonu
 * içeren alanlar tırnak içine alınır. RFC 4180 yeterli alt küme.
 */
interface CsvHeaderLabels {
  fullName: string;
  primaryPhone: string;
  allPhones: string;
  addresses: string;
  totalOrders: string;
  blacklisted: string;
  createdAt: string;
}

function buildCsv(rows: CustomerExportRow[], labels: CsvHeaderLabels): string {
  const headers = [
    labels.fullName,
    labels.primaryPhone,
    labels.allPhones,
    labels.addresses,
    labels.totalOrders,
    labels.blacklisted,
    labels.createdAt,
  ];
  const lines = [headers.map(csvEscape).join(',')];
  for (const r of rows) {
    lines.push(
      [
        r.fullName,
        r.primaryPhone ?? '',
        r.phones.join(' | '),
        r.addresses.join(' | '),
        String(r.totalOrders),
        r.isBlacklisted ? 'Evet' : 'Hayir',
        r.createdAt,
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return lines.join('\r\n');
}

function csvEscape(v: string): string {
  if (v === '') return '';
  if (/[",\r\n]/.test(v)) {
    return `"${v.replace(/"/g, '""')}"`;
  }
  return v;
}
