import { useState, type FormEvent } from 'react';
import { OPPORTUNITY_STAGES, type OpportunityData } from '@personal-os/shared';
import { EmptyState, ErrorPanel, LoadingPanel } from '@/components/states';
import { Button } from '@/components/ui/button';
import { localDateString } from '@/features/finance/money';
import { failureMessage, isConflict, useLifeResource } from '@/features/life/shared-helpers';
import { FIELD_CLASS } from '@/features/planning/fields';
import { personalRecordsApi } from '@/lib/api';
import { attentionFor, OPPORTUNITY_STAGE_LABEL, orderPipeline, type Attention } from './pipeline';

interface Item {
  readonly key: string;
  readonly data: OpportunityData;
  readonly version: number;
}

const ATTENTION_TEXT: Record<Exclude<Attention, null>, string> = {
  overdue: 'Próximo passo atrasado',
  soon: 'Próximo passo em até 3 dias',
  stale: 'Sem resposta há 14+ dias',
};
const formatDate = (date: string) => date.split('-').reverse().join('/');

export function Opportunities() {
  const state = useLifeResource(async (signal) => {
    const rows = await personalRecordsApi.list('opportunity', signal);
    return rows.map((row) => ({
      key: row.key,
      data: row.data as unknown as OpportunityData,
      version: row.version,
    }));
  }, []);
  const [editing, setEditing] = useState<Item | 'new' | null>(null);
  const today = localDateString(new Date());

  if (state.data === null) {
    return state.status === 'error' ? (
      <ErrorPanel
        title="Não foi possível carregar as oportunidades"
        message={state.error ?? 'Tente novamente.'}
        onRetry={state.reload}
      />
    ) : (
      <LoadingPanel label="Carregando oportunidades…" />
    );
  }
  const items = orderPipeline(state.data.map((item) => ({ ...item, ...item.data })));
  const done = () => {
    setEditing(null);
    state.reload();
  };

  return (
    <section aria-label="Oportunidades" className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Oportunidades</h2>
        {editing === null && (
          <Button type="button" onClick={() => setEditing('new')}>
            Nova oportunidade
          </Button>
        )}
      </div>
      {editing !== null && (
        <OpportunityForm
          item={editing === 'new' ? null : editing}
          onDone={done}
          onConflict={state.reload}
          onCancel={() => setEditing(null)}
        />
      )}
      {items.length === 0 ? (
        <EmptyState
          title="Nenhuma oportunidade acompanhada"
          description="Registre vagas e conversas para não perder prazos e próximos passos."
        />
      ) : (
        <ul className="space-y-2">
          {items.map((item) => {
            const attention = attentionFor(item, today);
            return (
              <li key={item.key} className="rounded-xl border border-border bg-card p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-medium">
                    {item.company} — {item.role}
                  </p>
                  <span className="rounded-full border border-border px-2 py-0.5 text-xs">
                    {OPPORTUNITY_STAGE_LABEL[item.stage]}
                  </span>
                </div>
                {item.nextStepOn !== null && (
                  <p className="text-sm text-muted-foreground">
                    Próximo passo: {item.nextStep ?? 'definir'} em {formatDate(item.nextStepOn)}
                  </p>
                )}
                {attention !== null && (
                  <p className="text-sm font-medium text-warning">{ATTENTION_TEXT[attention]}</p>
                )}
                {item.url !== null && /^https?:\/\//i.test(item.url) && (
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm underline"
                  >
                    Abrir vaga
                  </a>
                )}
                {item.notes !== null && <p className="mt-1 text-sm">{item.notes}</p>}
                <div className="mt-2 flex gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      setEditing({ key: item.key, data: item.data, version: item.version })
                    }
                  >
                    Editar
                  </Button>
                  <ArchiveButton itemKey={item.key} version={item.version} onDone={state.reload} />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ArchiveButton({
  itemKey,
  version,
  onDone,
}: {
  itemKey: string;
  version: number;
  onDone: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          if (!window.confirm('Remover esta oportunidade da lista?')) return;
          personalRecordsApi
            .archive('opportunity', itemKey, crypto.randomUUID(), version)
            .then(onDone)
            .catch((cause: unknown) => {
              if (!isConflict(cause)) return setError(failureMessage(cause));
              setError(
                'Esta oportunidade mudou em outra aba e não foi removida. Confira a versão atual antes de remover.',
              );
              onDone();
            });
        }}
      >
        Remover
      </Button>
      {error !== null && (
        <span role="alert" className="text-sm text-destructive">
          {error}
        </span>
      )}
    </>
  );
}

function OpportunityForm({
  item,
  onDone,
  onConflict,
  onCancel,
}: {
  item: Item | null;
  onDone: () => void;
  onConflict: () => void;
  onCancel: () => void;
}) {
  const d = item?.data;
  // Versão em que o formulário se baseia: só muda quando o usuário é avisado do conflito.
  const [version, setVersion] = useState(item?.version);
  const [company, setCompany] = useState(d?.company ?? '');
  const [role, setRole] = useState(d?.role ?? '');
  const [stage, setStage] = useState<OpportunityData['stage']>(d?.stage ?? 'interesse');
  const [appliedOn, setAppliedOn] = useState(d?.appliedOn ?? '');
  const [nextStepOn, setNextStepOn] = useState(d?.nextStepOn ?? '');
  const [nextStep, setNextStep] = useState(d?.nextStep ?? '');
  const [url, setUrl] = useState(d?.url ?? '');
  const [notes, setNotes] = useState(d?.notes ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const orNull = (value: string) => (value.trim() === '' ? null : value.trim());

  /** Avisa e mantém o que foi digitado; a versão atual aparece na lista e salvar de novo a substitui. */
  async function conflicted(key: string) {
    try {
      const rows = await personalRecordsApi.list('opportunity');
      const current = rows.find((row) => row.key === key);
      setVersion(current?.version);
      setError(
        current === undefined
          ? 'Esta oportunidade foi removida em outra aba. O que você digitou foi mantido; salve de novo para recriá-la.'
          : 'Esta oportunidade mudou em outra aba. O que você digitou foi mantido; confira a versão atual na lista e salve de novo para substituí-la.',
      );
      onConflict();
    } catch (cause) {
      setError(failureMessage(cause));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (company.trim() === '' || role.trim() === '') return setError('Informe empresa e cargo.');
    setBusy(true);
    setError(null);
    try {
      const data: OpportunityData = {
        company: company.trim(),
        role: role.trim(),
        stage,
        appliedOn: orNull(appliedOn),
        nextStepOn: orNull(nextStepOn),
        nextStep: orNull(nextStep),
        url: orNull(url),
        notes: orNull(notes),
      };
      await personalRecordsApi.save(
        'opportunity',
        item?.key ?? crypto.randomUUID(),
        data,
        crypto.randomUUID(),
        version,
      );
      onDone();
    } catch (cause) {
      if (isConflict(cause) && item !== null) await conflicted(item.key);
      else setError(failureMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={(event) => void submit(event)}
      aria-label="Oportunidade"
      className="space-y-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-muted-foreground">
          Empresa
          <input
            className={FIELD_CLASS}
            maxLength={120}
            value={company}
            onChange={(e) => setCompany(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Cargo
          <input
            className={FIELD_CLASS}
            maxLength={120}
            value={role}
            onChange={(e) => setRole(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Etapa
          <select
            className={FIELD_CLASS}
            value={stage}
            onChange={(e) => setStage(e.target.value as typeof stage)}
          >
            {OPPORTUNITY_STAGES.map((value) => (
              <option key={value} value={value}>
                {OPPORTUNITY_STAGE_LABEL[value]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted-foreground">
          Data da candidatura
          <input
            type="date"
            className={FIELD_CLASS}
            value={appliedOn}
            onChange={(e) => setAppliedOn(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Próximo passo
          <input
            className={FIELD_CLASS}
            maxLength={200}
            value={nextStep}
            onChange={(e) => setNextStep(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Data do próximo passo
          <input
            type="date"
            className={FIELD_CLASS}
            value={nextStepOn}
            onChange={(e) => setNextStepOn(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground sm:col-span-2">
          Link da vaga (http/https)
          <input
            className={FIELD_CLASS}
            maxLength={500}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <label className="text-xs text-muted-foreground sm:col-span-2">
          Observações
          <textarea
            className={FIELD_CLASS}
            maxLength={2000}
            rows={3}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
      </div>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? 'Salvando…' : 'Salvar oportunidade'}
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancelar
        </Button>
      </div>
      {error !== null && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
