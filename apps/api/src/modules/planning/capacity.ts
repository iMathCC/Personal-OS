import { sql } from 'drizzle-orm';
import { newId } from '@personal-os/db';
import {
  calculateCapacity,
  notFound,
  shiftLocalDate,
  conflict,
  weekStartFor,
  type CapacityCommitment,
  type CapacityInput,
} from '@personal-os/domain';
import {
  capacityProfileDtoSchema,
  capacityResultDtoSchema,
  type CapacityProfileDto,
  type CapacityQuery,
  type SaveCapacityProfileRequest,
} from '@personal-os/shared';
import { executeIdempotent, type IdempotentResult } from '../operations/idempotency';
import { envelope, type MutatingRequest } from '../goals/service';
import {
  MANUAL_SOURCE_ID,
  READ_LIMIT,
  type PlanningContext,
  todayFor,
  parseArray,
  mutationContext,
  assertVersion,
  audit,
} from './context';

const TASK_LIMIT = 2_000;

interface ProfileRow {
  id: string;
  weeklyMinutes: number;
  contingencyPercent: number;
  allocationsJson: string;
  preferencesJson: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface UnavailabilityRow {
  id: string;
  from: string;
  to: string;
  reason: string | null;
  minutesPerDay: number | null;
}

export function allocationsFrom(value: string): { areaId: string; percent: number }[] {
  return parseArray(value)
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .flatMap((item) => {
      if (typeof item.areaId !== 'string' || typeof item.percent !== 'number') return [];
      return [{ areaId: item.areaId, percent: item.percent }];
    });
}

function preferencesFrom(value: string): string[] {
  return parseArray(value).filter((item): item is string => typeof item === 'string');
}

export async function loadProfile(ctx: PlanningContext): Promise<ProfileRow | undefined> {
  const rows = (await ctx.db.all(sql`
    SELECT id, weekly_minutes AS "weeklyMinutes", contingency_percent AS "contingencyPercent",
      allocations_json AS "allocationsJson", preferences_json AS "preferencesJson",
      version, created_at AS "createdAt", updated_at AS "updatedAt"
    FROM capacity_profiles WHERE is_active = 1 LIMIT 1
  `)) as ProfileRow[];
  return rows[0];
}

export async function loadUnavailability(
  ctx: PlanningContext,
  profileId: string,
): Promise<UnavailabilityRow[]> {
  return (await ctx.db.all(sql`
    SELECT id, from_date AS "from", to_date AS "to", reason, minutes_per_day AS "minutesPerDay"
    FROM capacity_unavailability WHERE profile_id = ${profileId}
    ORDER BY from_date ASC LIMIT ${READ_LIMIT}
  `)) as UnavailabilityRow[];
}

export async function getCapacityProfile(ctx: PlanningContext): Promise<CapacityProfileDto | null> {
  const profile = await loadProfile(ctx);
  if (profile === undefined) return null;
  return capacityProfileDtoSchema.parse({
    id: profile.id,
    weeklyMinutes: profile.weeklyMinutes,
    contingencyPercent: profile.contingencyPercent,
    allocations: allocationsFrom(profile.allocationsJson),
    preferences: preferencesFrom(profile.preferencesJson),
    unavailability: (await loadUnavailability(ctx, profile.id)).map((row) => ({
      id: row.id,
      from: row.from,
      to: row.to,
      reason: row.reason,
      minutesPerDay: row.minutesPerDay,
    })),
    version: profile.version,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  });
}

interface CommitmentRow {
  id: string;
  title: string;
  areaId: string;
  projectId: string | null;
  goalId: string | null;
  estimateMinutes: number | null;
  status: string;
  dueDate: string | null;
  blocked: number;
}

export async function loadCommitments(
  ctx: PlanningContext,
  weekEnd: string,
): Promise<CapacityCommitment[]> {
  const rows = (await ctx.db.all(sql`
    SELECT t.id AS "id", t.title AS "title", t.project_id AS "projectId", t.goal_id AS "goalId",
      t.estimate_minutes AS "estimateMinutes", t.status AS "status", t.due_date AS "dueDate",
      COALESCE(g.area_id, pg.area_id, (SELECT id FROM areas WHERE key = 'life' LIMIT 1)) AS "areaId",
      CASE WHEN EXISTS (
        SELECT 1 FROM task_dependencies td INNER JOIN tasks dep ON dep.id = td.depends_on_task_id
        WHERE td.task_id = t.id AND dep.status NOT IN ('completed','cancelled') AND dep.deleted_at IS NULL
      ) THEN 1 ELSE 0 END AS "blocked"
    FROM tasks t
    LEFT JOIN goals g ON g.id = t.goal_id
    LEFT JOIN project_goals pgl ON pgl.project_id = t.project_id
    LEFT JOIN goals pg ON pg.id = pgl.goal_id
    WHERE t.deleted_at IS NULL AND (t.due_date IS NULL OR t.due_date <= ${weekEnd})
    ORDER BY t.due_date ASC, t.id ASC
    LIMIT ${TASK_LIMIT}
  `)) as CommitmentRow[];
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    areaId: row.areaId,
    projectId: row.projectId,
    goalId: row.goalId,
    estimateMinutes: row.estimateMinutes,
    status: row.status,
    blocked: row.blocked === 1,
  }));
}

export async function computeCapacity(
  ctx: PlanningContext,
  query: CapacityQuery,
): Promise<ReturnType<typeof capacityResultDtoSchema.parse>> {
  const profile = await loadProfile(ctx);
  const weekStart = query.weekStart ?? weekStartFor(todayFor(ctx));
  const unavailability = profile === undefined ? [] : await loadUnavailability(ctx, profile.id);
  const input: CapacityInput = {
    weekStart,
    configuredMinutes: profile?.weeklyMinutes ?? 0,
    contingencyPercent: profile?.contingencyPercent ?? 0,
    allocations: profile === undefined ? [] : allocationsFrom(profile.allocationsJson),
    unavailability: unavailability.map((row) => ({
      from: row.from,
      to: row.to,
      minutesPerDay: row.minutesPerDay,
    })),
    commitments: await loadCommitments(ctx, shiftLocalDate(weekStart, 6)),
  };
  return capacityResultDtoSchema.parse(calculateCapacity(input));
}

export async function saveCapacityProfile(
  ctx: PlanningContext,
  request: MutatingRequest,
  input: SaveCapacityProfileRequest,
  expectedVersion?: number,
): Promise<IdempotentResult> {
  const current = await loadProfile(ctx);
  const unique = [...new Set(input.allocations.map((item) => item.areaId))];
  return executeIdempotent(
    {
      ...mutationContext(ctx, request),
      validate: async () => {
        if (current === undefined) {
          if (expectedVersion !== undefined)
            throw conflict('Perfil de capacidade não existe para versão informada.');
        } else {
          assertVersion(
            expectedVersion,
            current.version,
            'Perfil de capacidade foi alterado por outra operação.',
          );
        }
        if (unique.length > 0) {
          const rows = (await ctx.db.all(sql`
            SELECT id FROM areas WHERE id IN (${sql.join(
              unique.map((id) => sql`${id}`),
              sql`, `,
            )})
              AND deleted_at IS NULL LIMIT ${unique.length}
          `)) as { id: string }[];
          if (rows.length !== unique.length) throw notFound('Área de alocação não encontrada.');
        }
      },
    },
    ({ opId, now }) => {
      const id = newId();
      const after = {
        id,
        weeklyMinutes: input.weeklyMinutes,
        contingencyPercent: input.contingencyPercent,
        allocationsJson: JSON.stringify(input.allocations),
        preferencesJson: JSON.stringify(input.preferences ?? []),
        version: (current?.version ?? 0) + 1,
        createdAt: now,
        updatedAt: now,
      };
      return {
        status: 201 as const,
        bodyJson: envelope(
          ctx.requestId,
          capacityProfileDtoSchema.parse({
            ...after,
            allocations: input.allocations,
            preferences: input.preferences ?? [],
            unavailability: input.unavailability.map((row, index) => ({
              id: `${id}-${index}`,
              from: row.from,
              to: row.to,
              reason: row.reason ?? null,
              minutesPerDay: row.minutesPerDay ?? null,
            })),
          }),
        ),
        // Só desativa o perfil que foi lido: quem perde a corrida aborta o lote (409).
        // Sem perfil anterior, quem barra a segunda criação é o índice único do ativo.
        ...(current === undefined ? {} : { assertChangedAt: [0] }),
        statements: [
          ...(current === undefined
            ? []
            : [
                sql`UPDATE capacity_profiles SET is_active = 0, updated_operation_id = ${opId}, updated_at = ${now}
                  WHERE id = ${current.id} AND version = ${current.version} AND is_active = 1`,
              ]),
          sql`INSERT INTO capacity_profiles
            (id, weekly_minutes, contingency_percent, allocations_json, preferences_json, is_active, source_id, version, created_operation_id, created_at, updated_at)
            VALUES (${id}, ${after.weeklyMinutes}, ${after.contingencyPercent}, ${after.allocationsJson}, ${after.preferencesJson}, 1, ${MANUAL_SOURCE_ID}, ${after.version}, ${opId}, ${now}, ${now})`,
          ...input.unavailability.map(
            (row, index) => sql`INSERT INTO capacity_unavailability
            (id, profile_id, from_date, to_date, reason, minutes_per_day, created_at)
            VALUES (${`${id}-${index}`}, ${id}, ${row.from}, ${row.to}, ${row.reason ?? null}, ${row.minutesPerDay ?? null}, ${now})`,
          ),
          audit('capacity_profile', id, 'create', ctx, {
            weeklyMinutes: after.weeklyMinutes,
            version: after.version,
          }),
        ],
      };
    },
  );
}
