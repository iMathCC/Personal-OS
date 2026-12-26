import { personalRecordsApi } from '@/lib/api';
import type { ReviewState } from './review';

export interface ReviewData {
  readonly states: ReadonlyMap<string, ReviewState>;
  /** Versão de cada revisão carregada, enviada de volta ao gravar. */
  readonly versions: ReadonlyMap<string, number>;
  readonly goal: number | null;
  readonly goalVersion: number | undefined;
}

export async function loadReviewData(signal: AbortSignal): Promise<ReviewData> {
  const [reviews, goals] = await Promise.all([
    personalRecordsApi.list('reading_review', signal),
    personalRecordsApi.list('reading_goal', signal),
  ]);
  const states = new Map(reviews.map((r) => [r.key, r.data as unknown as ReviewState]));
  const versions = new Map(reviews.map((r) => [r.key, r.version]));
  const goal = goals.find((g) => g.key === 'weekly');
  const pages = (goal?.data as { pagesPerWeek?: number } | undefined)?.pagesPerWeek;
  return { states, versions, goal: pages ?? null, goalVersion: goal?.version };
}
