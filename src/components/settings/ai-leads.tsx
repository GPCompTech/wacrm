'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Target } from 'lucide-react';
import { Button } from '@/components/ui/button';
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

interface PipelineOption {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
}

interface BusinessTarget {
  id: string;
  name: string;
  pipelineId: string;
  stageId: string;
}

/** "Same pipeline as above" in a business's pipeline choice. */
const DEFAULT_PIPELINE = '__default__';

/**
 * Lead capture: the AI creates a deal in the chosen pipeline stage when a
 * customer shows real buying intent.
 */
export function AiLeadsCard({
  accountId,
  canEdit,
}: {
  accountId: string | null;
  canEdit: boolean;
}) {
  const t = useTranslations('Settings.aiLeads');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [pipelineId, setPipelineId] = useState('');
  const [stageId, setStageId] = useState('');
  const [pipelines, setPipelines] = useState<PipelineOption[]>([]);
  const [businesses, setBusinesses] = useState<BusinessTarget[]>([]);
  const loadedAccountIdRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/leads');
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error ?? t('loadFailed'));
        return;
      }
      setPipelines(data.pipelines ?? []);
      setEnabled(!!data.stage_id);
      setPipelineId(data.pipeline_id ?? '');
      setStageId(data.stage_id ?? '');
      setBusinesses(
        (
          (data.businesses ?? []) as {
            id: string;
            name: string;
            pipeline_id: string | null;
            stage_id: string | null;
          }[]
        ).map((b) => ({
          id: b.id,
          name: b.name,
          pipelineId: b.pipeline_id ?? '',
          stageId: b.stage_id ?? '',
        })),
      );
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void load();
  }, [accountId, load]);

  const stages = pipelines.find((p) => p.id === pipelineId)?.stages ?? [];
  const stagesOf = (id: string) => pipelines.find((p) => p.id === id)?.stages ?? [];
  const setBusinessTarget = (id: string, patch: Partial<BusinessTarget>) =>
    setBusinesses((prev) => prev.map((b) => (b.id === id ? { ...b, ...patch } : b)));

  const save = async () => {
    if (
      enabled &&
      (!pipelineId || !stageId || businesses.some((b) => b.pipelineId && !b.stageId))
    ) {
      toast.error(t('chooseStage'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/leads', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(enabled
            ? { pipeline_id: pipelineId, stage_id: stageId }
            : { pipeline_id: null, stage_id: null }),
          ...(businesses.length > 1
            ? {
                businesses: businesses.map((b) => ({
                  id: b.id,
                  pipeline_id: b.pipelineId || null,
                  stage_id: b.pipelineId ? b.stageId || null : null,
                })),
              }
            : {}),
        }),
      });
      const data = await res.json();
      if (res.ok) toast.success(t('saved'));
      else toast.error(data.error ?? t('saveFailed'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const disabled = !canEdit || saving;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Target className="h-4 w-4 text-primary" /> {t('title')}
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
            <div className="flex items-center gap-2">
              <Switch
                id="ai-leads-enabled"
                checked={enabled}
                onCheckedChange={setEnabled}
                disabled={disabled}
              />
              <Label htmlFor="ai-leads-enabled">{t('enable')}</Label>
            </div>

            {enabled &&
              (pipelines.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('noPipelines')}</p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label>{t('pipeline')}</Label>
                    <Select
                      value={pipelineId}
                      onValueChange={(v) => {
                        setPipelineId(v ?? '');
                        const first = pipelines.find((p) => p.id === v)?.stages[0];
                        setStageId(first?.id ?? '');
                      }}
                      disabled={disabled}
                    >
                      <SelectTrigger>
                        <SelectValue>
                          {pipelines.find((p) => p.id === pipelineId)?.name ?? t('choosePipeline')}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {pipelines.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label>{t('stage')}</Label>
                    <Select
                      value={stageId}
                      onValueChange={(v) => setStageId(v ?? '')}
                      disabled={disabled || stages.length === 0}
                    >
                      <SelectTrigger>
                        <SelectValue>
                          {stages.find((st) => st.id === stageId)?.name ?? t('chooseStage')}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {stages.map((s) => (
                          <SelectItem key={s.id} value={s.id}>
                            {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              ))}

            {enabled && pipelines.length > 0 && businesses.length > 1 && (
              <div className="space-y-3 border-t pt-4">
                <div>
                  <p className="text-sm font-medium">{t('perBusinessTitle')}</p>
                  <p className="text-xs text-muted-foreground">{t('perBusinessHelp')}</p>
                </div>
                {businesses.map((b) => {
                  const bStages = stagesOf(b.pipelineId);
                  return (
                    <div key={b.id} className="grid items-end gap-3 sm:grid-cols-3">
                      <p className="text-sm font-medium sm:pb-2">{b.name}</p>
                      <div className="space-y-2">
                        <Label className="text-xs text-muted-foreground">{t('pipeline')}</Label>
                        <Select
                          value={b.pipelineId || DEFAULT_PIPELINE}
                          onValueChange={(v) => {
                            const id = !v || v === DEFAULT_PIPELINE ? '' : v;
                            setBusinessTarget(b.id, {
                              pipelineId: id,
                              stageId: id ? (stagesOf(id)[0]?.id ?? '') : '',
                            });
                          }}
                          disabled={disabled}
                        >
                          <SelectTrigger>
                            <SelectValue>
                              {pipelines.find((p) => p.id === b.pipelineId)?.name ??
                                t('sameAsAbove')}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value={DEFAULT_PIPELINE}>{t('sameAsAbove')}</SelectItem>
                            {pipelines.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                {p.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label className="text-xs text-muted-foreground">{t('stage')}</Label>
                        <Select
                          value={b.stageId}
                          onValueChange={(v) => setBusinessTarget(b.id, { stageId: v ?? '' })}
                          disabled={disabled || !b.pipelineId}
                        >
                          <SelectTrigger>
                            <SelectValue>
                              {b.pipelineId
                                ? (bStages.find((st) => st.id === b.stageId)?.name ??
                                  t('chooseStage'))
                                : '—'}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {bStages.map((st) => (
                              <SelectItem key={st.id} value={st.id}>
                                {st.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {canEdit && (
              <div className="flex justify-end">
                <Button onClick={save} disabled={saving}>
                  {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  {t('save')}
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
