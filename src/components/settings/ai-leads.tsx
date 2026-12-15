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

  const save = async () => {
    if (enabled && (!pipelineId || !stageId)) {
      toast.error(t('chooseStage'));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/ai/leads', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          enabled
            ? { pipeline_id: pipelineId, stage_id: stageId }
            : { pipeline_id: null, stage_id: null },
        ),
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
