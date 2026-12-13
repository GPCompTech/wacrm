'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Plus, Trash2, Pencil, Store } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import { useTranslations } from 'next-intl';

export interface BusinessRow {
  id: string;
  name: string;
  button_label: string;
  description: string;
  instructions: string;
  sort_order: number;
  is_active: boolean;
}

/** Editor target: 'new' when creating, a business id when editing, null when closed. */
type EditTarget = 'new' | string | null;

const EMPTY = { name: '', buttonLabel: '', description: '', instructions: '', isActive: true };

/**
 * The businesses (brands / websites) that share this WhatsApp number.
 * With two or more, the AI works out which one a customer means — or
 * asks with buttons — and answers from that business's instructions and
 * knowledge documents.
 */
export function AiBusinessesCard({
  accountId,
  canEdit,
  onBusinessesChange,
}: {
  accountId: string | null;
  canEdit: boolean;
  onBusinessesChange: (businesses: BusinessRow[]) => void;
}) {
  const t = useTranslations('Settings.aiBusinesses');
  const [businesses, setBusinesses] = useState<BusinessRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<EditTarget>(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const loadedAccountIdRef = useRef<string | null>(null);

  const apply = useCallback(
    (rows: BusinessRow[]) => {
      setBusinesses(rows);
      onBusinessesChange(rows);
    },
    [onBusinessesChange],
  );

  const fetchBusinesses = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/businesses');
      const data = await res.json();
      if (res.ok) apply(data.businesses ?? []);
      else toast.error(data.error ?? t('loadFailed'));
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [apply, t]);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchBusinesses();
  }, [accountId, fetchBusinesses]);

  const openNew = () => {
    setEditing('new');
    setForm(EMPTY);
  };

  const openEdit = (b: BusinessRow) => {
    setEditing(b.id);
    setForm({
      name: b.name,
      buttonLabel: b.button_label,
      description: b.description ?? '',
      instructions: b.instructions ?? '',
      isActive: b.is_active,
    });
  };

  const cancel = () => {
    setEditing(null);
    setForm(EMPTY);
  };

  const save = async () => {
    const name = form.name.trim();
    const buttonLabel = form.buttonLabel.trim() || name;
    if (!name) {
      toast.error(t('nameRequired'));
      return;
    }
    if (buttonLabel.length > 20) {
      toast.error(t('buttonLabelTooLong'));
      return;
    }
    setSaving(true);
    try {
      const isNew = editing === 'new';
      const res = await fetch(
        isNew ? '/api/ai/businesses' : `/api/ai/businesses/${editing}`,
        {
          method: isNew ? 'POST' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            button_label: buttonLabel,
            description: form.description.trim(),
            instructions: form.instructions.trim(),
            is_active: form.isActive,
            ...(isNew ? { sort_order: businesses.length } : {}),
          }),
        },
      );
      const data = await res.json();
      if (res.ok) {
        toast.success(t('saved'));
        cancel();
        await fetchBusinesses();
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (b: BusinessRow) => {
    if (!window.confirm(t('confirmDelete', { name: b.name }))) return;
    try {
      const res = await fetch(`/api/ai/businesses/${b.id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('deleted'));
        apply(businesses.filter((x) => x.id !== b.id));
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('deleteFailed'));
      }
    } catch {
      toast.error(t('deleteFailed'));
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Store className="h-4 w-4 text-primary" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex items-center py-4 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
          </div>
        ) : (
          <>
            {businesses.length === 0 && editing === null && (
              <p className="text-sm text-muted-foreground">{t('none')}</p>
            )}

            {businesses.length > 0 && (
              <ul className="divide-y divide-border rounded-md border border-border">
                {businesses.map((b) => (
                  <li key={b.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-foreground">
                        {b.name}
                        {!b.is_active && (
                          <span className="ml-2 text-xs text-muted-foreground">
                            ({t('inactive')})
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {t('buttonShows', { label: b.button_label })}
                      </span>
                    </span>
                    {canEdit && (
                      <span className="flex shrink-0 gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 w-8 p-0"
                          onClick={() => openEdit(b)}
                          title={t('edit')}
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-8 w-8 p-0 text-destructive hover:text-destructive"
                          onClick={() => void remove(b)}
                          title={t('delete')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}

            {editing !== null ? (
              <div className="space-y-3 rounded-md border border-border p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="biz-name">{t('name')}</Label>
                    <Input
                      id="biz-name"
                      value={form.name}
                      maxLength={60}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                      placeholder={t('namePlaceholder')}
                      disabled={saving}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="biz-label">{t('buttonLabel')}</Label>
                    <Input
                      id="biz-label"
                      value={form.buttonLabel}
                      maxLength={20}
                      onChange={(e) => setForm({ ...form, buttonLabel: e.target.value })}
                      placeholder={t('buttonLabelPlaceholder')}
                      disabled={saving}
                    />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="biz-description">{t('about')}</Label>
                  <Textarea
                    id="biz-description"
                    value={form.description}
                    maxLength={2000}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                    placeholder={t('aboutPlaceholder')}
                    rows={3}
                    disabled={saving}
                  />
                  <p className="text-xs text-muted-foreground">{t('aboutHelp')}</p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="biz-instructions">{t('instructions')}</Label>
                  <Textarea
                    id="biz-instructions"
                    value={form.instructions}
                    maxLength={8000}
                    onChange={(e) => setForm({ ...form, instructions: e.target.value })}
                    placeholder={t('instructionsPlaceholder')}
                    rows={8}
                    disabled={saving}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    id="biz-active"
                    checked={form.isActive}
                    onCheckedChange={(v) => setForm({ ...form, isActive: v })}
                    disabled={saving}
                  />
                  <Label htmlFor="biz-active">{t('active')}</Label>
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={cancel} disabled={saving}>
                    {t('cancel')}
                  </Button>
                  <Button onClick={save} disabled={saving}>
                    {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {t('save')}
                  </Button>
                </div>
              </div>
            ) : (
              canEdit && (
                <Button variant="outline" size="sm" onClick={openNew}>
                  <Plus className="mr-2 h-4 w-4" /> {t('add')}
                </Button>
              )
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
