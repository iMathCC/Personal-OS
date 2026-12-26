import { useState, type FormEvent } from 'react';
import type { ReadingNoteDto, ReadingSessionDto } from '@personal-os/shared';
import { Button } from '@/components/ui/button';
import { failureMessage, isConflict } from '@/features/life/shared-helpers';
import { FIELD_CLASS } from '@/features/planning/fields';
import { personalRecordsApi } from '@/lib/api';
import { loadReviewData, type ReviewData } from './review-data';
import { dueNotes, nextReview, weeklyGoalProgress, type ReviewRating } from './review';

export function ReviewAndGoal({
  notes,
  sessions,
  review,
  today,
  onChanged,
}: {
  readonly notes: readonly ReadingNoteDto[];
  readonly sessions: readonly ReadingSessionDto[];
  readonly review: ReviewData;
  readonly today: string;
  readonly onChanged: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [goalText, setGoalText] = useState(review.goal === null ? '' : String(review.goal));
  // Versão em que o texto digitado se baseia: não acompanha recargas da tela, só gravações e avisos.
  const [goalVersion, setGoalVersion] = useState(review.goalVersion);
  const [rating, setRating] = useState(false);
  const due = dueNotes(notes, review.states, today);
  const progress = review.goal === null ? null : weeklyGoalProgress(sessions, review.goal, today);

  async function rate(note: ReadingNoteDto, value: ReviewRating) {
    setError(null);
    setRating(true);
    try {
      await personalRecordsApi.save(
        'reading_review',
        note.id,
        nextReview(review.states.get(note.id) ?? null, value, today),
        crypto.randomUUID(),
        review.versions.get(note.id),
      );
      onChanged();
    } catch (cause) {
      if (isConflict(cause)) {
        setError('A revisão desta nota já mudou em outra aba. A fila foi atualizada.');
        onChanged();
      } else setError(failureMessage(cause));
    } finally {
      setRating(false);
    }
  }

  /** Avisa, mostra a meta atual e mantém o que foi digitado; salvar de novo substitui. */
  async function goalConflict() {
    try {
      const current = await loadReviewData(new AbortController().signal);
      setGoalVersion(current.goalVersion);
      const now = current.goal === null ? '' : ` Agora ela é de ${current.goal} páginas.`;
      setError(
        `A meta mudou em outra aba.${now} O que você digitou foi mantido; salve de novo para substituir.`,
      );
      onChanged();
    } catch (cause) {
      setError(failureMessage(cause));
    }
  }

  async function saveGoal(event: FormEvent) {
    event.preventDefault();
    const pages = Number(goalText.trim());
    if (!Number.isInteger(pages) || pages < 1 || pages > 10000)
      return setError('A meta deve ser um número inteiro de páginas entre 1 e 10000.');
    setError(null);
    try {
      const saved = await personalRecordsApi.save(
        'reading_goal',
        'weekly',
        { pagesPerWeek: pages },
        crypto.randomUUID(),
        goalVersion,
      );
      setGoalVersion(saved.version);
      onChanged();
    } catch (cause) {
      if (isConflict(cause)) await goalConflict();
      else setError(failureMessage(cause));
    }
  }

  return (
    <div className="space-y-4">
      <section
        aria-label="Meta semanal de leitura"
        className="rounded-xl border border-border bg-card p-4"
      >
        <h2 className="text-base font-semibold">Meta semanal</h2>
        {progress !== null && (
          <p className="mt-1 text-sm">
            {progress.pages} de {progress.target} páginas esta semana (
            {Math.round(progress.ratio * 100)}%).
          </p>
        )}
        <form onSubmit={(event) => void saveGoal(event)} className="mt-2 flex items-end gap-2">
          <label className="text-xs text-muted-foreground">
            Páginas por semana
            <input
              className={FIELD_CLASS}
              inputMode="numeric"
              value={goalText}
              onChange={(e) => setGoalText(e.target.value)}
            />
          </label>
          <Button type="submit" variant="outline">
            Salvar meta
          </Button>
        </form>
      </section>
      <section
        aria-label="Revisão de notas"
        className="rounded-xl border border-border bg-card p-4"
      >
        <h2 className="text-base font-semibold">Revisar hoje</h2>
        {due.length === 0 ? (
          <p className="mt-1 text-sm text-muted-foreground">
            Nenhuma nota para revisar agora. Notas novas entram na fila a partir do dia seguinte.
          </p>
        ) : (
          <ul className="mt-2 space-y-3">
            {due.slice(0, 5).map((note) => (
              <li key={note.id} className="space-y-2">
                <p className="text-sm">{note.content}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={rating}
                    onClick={() => void rate(note, 'again')}
                  >
                    Esqueci
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={rating}
                    onClick={() => void rate(note, 'good')}
                  >
                    Lembrei
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={rating}
                    onClick={() => void rate(note, 'easy')}
                  >
                    Fácil
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {due.length > 5 && (
          <p className="mt-2 text-xs text-muted-foreground">+{due.length - 5} na fila.</p>
        )}
        {error !== null && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </section>
    </div>
  );
}
