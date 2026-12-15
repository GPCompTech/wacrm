'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Loader2,
  Plus,
  Trash2,
  Pencil,
  Layers,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';
import { AI_PROVIDER_DEFAULT_MODEL } from '@/lib/ai/defaults';
import type { AiProvider } from '@/lib/ai/types';

interface BackupModelRow {
  id: string;
  provider: AiProvider;
  model: string;
  base_url: string | null;
  sort_order: number;
  is_active: boolean;
}

interface CooldownRow {
  slot: string;
  cooldown_until: string;
  last_error: string | null;
}

const PROVIDER_LABEL: Record<AiProvider, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic (Claude)',
  openai_compatible: 'OpenAI-compatible (Gemini, Groq, OpenRouter…)',
};

type EditTarget = 'new' | string | null;

const EMPTY = {
  provider: 'openai_compatible' as AiProvider,
  model: '',
  baseUrl: '',
  apiKey: '',
  isActive: true,
};

/**
 * Backup models: tried in order when the main model (configured above)
 * is out of quota or unavailable. Shows each model's current status.
 */
export function AiModelsCard({
  accountId,
  canEdit,
  mainModel,
}: {
  accountId: string | null;
  canEdit: boolean;
  /** The main model's name, for the status line (null when not set up). */
  mainModel: string | null;
}) {
  const t = useTranslations('Settings.aiModels');
  const [models, setModels] = useState<BackupModelRow[]>([]);
  const [cooldowns, setCooldowns] = useState<CooldownRow[]>([]);
  const [pending, setPending] = useState(0);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<EditTarget>(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchModels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/models');
      const data = await res.json();
      if (res.ok) {
        setModels(data.models ?? []);
        setCooldowns(data.cooldowns ?? []);
        setPending(data.pending ?? 0);
      } else {
        toast.error(data.error ?? t('loadFailed'));
      }
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchModels();
  }, [accountId, fetchModels]);

  const status = (slot: string) => {
    const cd = cooldowns.find((c) => c.slot === slot);
    if (!cd || Date.parse(cd.cooldown_until) <= Date.now()) {
      return <span className="text-xs text-emerald-600">{t('available')}</span>;
    }
    const time = new Date(cd.cooldown_until).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    return (
      <span className="block text-xs text-amber-600" title={cd.last_error ?? undefined}>
        {t('coolingDown', { time })}
      </span>
    );
  };

  const openNew = () => {
    setEditing('new');
    setForm(EMPTY);
  };

  const openEdit = (m: BackupModelRow) => {
    setEditing(m.id);
    setForm({
      provider: m.provider,
      model: m.model,
      baseUrl: m.base_url ?? '',
      apiKey: '',
      isActive: m.is_active,
    });
  };

  const cancel = () => {
    setEditing(null);
    setForm(EMPTY);
  };

  const save = async () => {
    const model = form.model.trim();
    if (!model) {
      toast.error(t('modelRequired'));
      return;
    }
    const isNew = editing === 'new';
    if (isNew && !form.apiKey.trim()) {
      toast.error(t('apiKeyRequired'));
      return;
    }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        provider: form.provider,
        model,
        base_url: form.provider === 'openai_compatible' ? form.baseUrl.trim() : null,
        is_active: form.isActive,
      };
      if (form.apiKey.trim()) body.api_key = form.apiKey.trim();
      const res = await fetch(isNew ? '/api/ai/models' : `/api/ai/models/${editing}`, {
        method: isNew ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success(t('saved'));
        cancel();
        await fetchModels();
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const patch = async (id: string, body: Record<string, unknown>) => {
    const res = await fetch(`/api/ai/models/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error ?? t('saveFailed'));
    }
  };

  const move = async (index: number, dir: -1 | 1) => {
    const other = index + dir;
    if (other < 0 || other >= models.length) return;
    const reordered = [...models];
    [reordered[index], reordered[other]] = [reordered[other], reordered[index]];
    setModels(reordered);
    try {
      // Renumber everything so equal / gapped sort orders can't stick.
      await Promise.all(
        reordered.map((m, i) =>
          m.sort_order === i ? null : patch(m.id, { sort_order: i }),
        ),
      );
      await fetchModels();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('saveFailed'));
      await fetchModels();
    }
  };

  const toggle = async (m: BackupModelRow, isActive: boolean) => {
    try {
      await patch(m.id, { is_active: isActive });
      setModels((rows) => rows.map((r) => (r.id === m.id ? { ...r, is_active: isActive } : r)));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('saveFailed'));
    }
  };

  const remove = async (m: BackupModelRow) => {
    if (!window.confirm(t('confirmDelete', { model: m.model }))) return;
    try {
      const res = await fetch(`/api/ai/models/${m.id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('deleted'));
        setModels((rows) => rows.filter((r) => r.id !== m.id));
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
          <Layers className="h-4 w-4 text-primary" /> {t('title')}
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
            {pending > 0 && (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                {t('queued', { count: pending })}
              </p>
            )}

            <ul className="divide-y divide-border rounded-md border border-border">
              {mainModel && (
                <li className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-foreground">
                      1. {mainModel}{' '}
                      <span className="text-xs text-muted-foreground">({t('main')})</span>
                    </span>
                    {status('primary')}
                  </span>
                </li>
              )}
              {models.map((m, i) => (
                <li key={m.id} className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-foreground">
                      {i + (mainModel ? 2 : 1)}. {m.model}{' '}
                      <span className="text-xs text-muted-foreground">
                        {PROVIDER_LABEL[m.provider].split(' (')[0]}
                        {!m.is_active && ` · ${t('inactive')}`}
                      </span>
                    </span>
                    {m.is_active && status(m.id)}
                  </span>
                  {canEdit && (
                    <span className="flex shrink-0 items-center gap-1">
                      <Switch
                        checked={m.is_active}
                        onCheckedChange={(v) => void toggle(m, v)}
                        aria-label={t('active')}
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => void move(i, -1)}
                        disabled={i === 0}
                        title={t('moveUp')}
                      >
                        <ArrowUp className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => void move(i, 1)}
                        disabled={i === models.length - 1}
                        title={t('moveDown')}
                      >
                        <ArrowDown className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => openEdit(m)}
                        title={t('edit')}
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0 text-destructive hover:text-destructive"
                        onClick={() => void remove(m)}
                        title={t('delete')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </span>
                  )}
                </li>
              ))}
            </ul>

            {models.length === 0 && editing === null && (
              <p className="text-sm text-muted-foreground">{t('none')}</p>
            )}

            {editing !== null ? (
              <div className="space-y-3 rounded-md border border-border p-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label>{t('provider')}</Label>
                    <Select
                      value={form.provider}
                      onValueChange={(v) => setForm({ ...form, provider: v as AiProvider })}
                      disabled={saving}
                    >
                      <SelectTrigger>
                        <SelectValue>{PROVIDER_LABEL[form.provider]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {(Object.keys(PROVIDER_LABEL) as AiProvider[]).map((p) => (
                          <SelectItem key={p} value={p}>
                            {PROVIDER_LABEL[p]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="backup-model">{t('model')}</Label>
                    <Input
                      id="backup-model"
                      value={form.model}
                      maxLength={200}
                      onChange={(e) => setForm({ ...form, model: e.target.value })}
                      placeholder={AI_PROVIDER_DEFAULT_MODEL[form.provider]}
                      disabled={saving}
                    />
                  </div>
                </div>
                {form.provider === 'openai_compatible' && (
                  <div className="space-y-2">
                    <Label htmlFor="backup-base-url">{t('baseUrl')}</Label>
                    <Input
                      id="backup-base-url"
                      value={form.baseUrl}
                      onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                      placeholder="https://generativelanguage.googleapis.com/v1beta/openai"
                      disabled={saving}
                      autoComplete="off"
                    />
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="backup-key">{t('apiKey')}</Label>
                  <Input
                    id="backup-key"
                    type="password"
                    value={form.apiKey}
                    onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                    placeholder={editing === 'new' ? '' : t('apiKeyKeep')}
                    disabled={saving}
                    autoComplete="off"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Switch
                    id="backup-active"
                    checked={form.isActive}
                    onCheckedChange={(v) => setForm({ ...form, isActive: v })}
                    disabled={saving}
                  />
                  <Label htmlFor="backup-active">{t('active')}</Label>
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
