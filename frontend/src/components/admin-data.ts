import { useCallback, useEffect, useRef, useState } from 'react';
import { authRequest } from '../auth';
import type { StudioQuota } from '../types';

type Metric = number | null;
type TimeValue = string | number | null;
export interface UsageUser { hosted?: number; id: string; email: string; name: string; role: string; created_at: TimeValue; last_seen: TimeValue; last_ip: string | null; tasks: Metric; images: Metric; credits: Metric }
export interface UsageTask { id: string; owner_email: string; owner_name: string; owner_role: string; model: string | null; status: string; requested: Metric; completed: Metric; started_at: TimeValue; seconds: Metric; credits: Metric; hidden_at: TimeValue; purged_at?: TimeValue; purge_finished_at?: TimeValue }
export interface UsageOverview { summary: { users: Metric; tasks: Metric; images: Metric; credits: Metric }; users: UsageUser[]; tasks: UsageTask[] }
export interface ModelPolicy {
  id: string; name: string; kind: 'cloud' | 'local' | 'video'; enabled?: boolean;
  maxImages: number; maxReferences: number; maxSide?: number; maxSteps?: number;
  resolutions?: string[]; qualities?: string[]; ratios?: string[]; operations?: string[]; formats?: string[]; exactSize?: boolean;
  inputs?: string[]; maxSeconds?: number;
}
export interface ModelEntry { supported: ModelPolicy; policy: ModelPolicy; video?: { revision: number; provider: string; configured: boolean } }
export interface VideoPolicy { enabled: boolean; resolutions: string[]; ratios: string[]; inputs: string[]; max_seconds: number }
export interface VideoManagementData { models: { id: string; label: string; provider: string; configured: boolean; revision: number;
  policy: VideoPolicy; supported: Omit<VideoPolicy, 'enabled'> }[] }

export function videoEntries(data: VideoManagementData): ModelEntry[] {
  return data.models.map(({ id, label, provider, configured, revision, supported, policy }) => {
    const fields = (p: Omit<VideoPolicy, 'enabled'>): ModelPolicy => ({id, name:label, kind:'video', maxImages:0, maxReferences:0,
      ratios:p.ratios, resolutions:p.resolutions, inputs:p.inputs, maxSeconds:p.max_seconds});
    return {supported:fields(supported), policy:{...fields(policy), enabled:policy.enabled}, video:{provider, configured, revision}};
  });
}
export interface Person { id: string; name: string; email: string; quota: StudioQuota }
export interface ManagementData { models: ModelEntry[]; users: Person[] }
export const policyEndpoint = 'admin/model-management';

export function metric(value: Metric | undefined, maximumFractionDigits = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN', { maximumFractionDigits }) : '—';
}

export function time(value: TimeValue | undefined) {
  if (value == null || value === '') return '—';
  const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}

export function useAdminQuery<T>(endpoint: string, enabled = true) {
  const [state, setState] = useState<{data?: T; loading: boolean; error: string; version: number}>({loading: true, error: '', version: 0});
  const request = useRef<AbortController | null>(null);
  const replace = useCallback((data: T) => {
    request.current?.abort();
    setState(previous => ({data, loading: false, error: '', version: previous.version + 1}));
  }, []);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState(previous => ({...previous, loading: true, error: ''}));
    try {
      const data = await authRequest<T>(endpoint, undefined, controller.signal);
      if (!controller.signal.aborted) setState(previous => ({data, loading: false, error: '', version: previous.version + 1}));
    } catch (error) {
      if (!controller.signal.aborted) setState(previous => ({...previous, loading: false, error: error instanceof Error ? error.message : '读取失败。'}));
    }
  }, [endpoint]);
  useEffect(() => {
    if (enabled) void refresh();
    return () => request.current?.abort();
  }, [enabled, refresh]);
  return {...state, refresh, replace};
}
