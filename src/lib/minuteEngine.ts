import { MatchEvent, MatchPlayerRecord } from '@/types';
import { isAttendanceIncludedInStats, isMatchIncludedInMinuteStats, getLinkedPlayerId } from './statsPolicy';

export interface PlayerInterval {
  playerId: string;
  startSecond: number;
  endSecond: number;
}

export interface CalculationResult {
  playerSeconds: Record<string, number>;
  playerMinutes: Record<string, number>;
  activeOnPitch: Set<string>;
  currentMatchSecond: number;
  isClockRunning: boolean;
}

const EVENT_SORT_PRIORITY: Record<MatchEvent['type'], number> = {
  MATCH_START: 0,
  CLOCK_PAUSE: 1,
  CLOCK_RESUME: 2,
  HALF_END: 3,
  SUBSTITUTION: 4,
  SECOND_HALF_START: 5,
  GOAL_MAREO: 6,
  GOAL_RIVAL: 7,
  MATCH_END: 8,
};

export function sortMatchEvents(events: MatchEvent[]): MatchEvent[] {
  return [...events].sort((a, b) => {
    if (a.matchSecond !== b.matchSecond) return a.matchSecond - b.matchSecond;
    if (a.realTimestamp && b.realTimestamp && a.realTimestamp !== b.realTimestamp) {
      return a.realTimestamp.localeCompare(b.realTimestamp);
    }
    return (EVENT_SORT_PRIORITY[a.type] ?? 99) - (EVENT_SORT_PRIORITY[b.type] ?? 99);
  });
}

/**
 * Calcula el segundo actual de reloj cuando el cronómetro está en marcha,
 * compensando suspensiones/bloqueos de pantalla mediante realTimestamp.
 */
export function recoverLiveClockSecond(
  events: MatchEvent[],
  halfSeconds: number,
  totalMatchSeconds: number,
  nowMs = Date.now(),
  speedMultiplier = 1
): number {
  const sorted = sortMatchEvents(events);
  const calc = calculateMinutesFromEvents(sorted);

  if (sorted.some((e) => e.type === 'MATCH_END')) {
    return Math.min(totalMatchSeconds, calc.currentMatchSecond);
  }
  const hasSecondHalfStart = sorted.some((e) => e.type === 'SECOND_HALF_START');
  const hasHalfEnd = sorted.some((e) => e.type === 'HALF_END');
  if (hasHalfEnd && !hasSecondHalfStart) {
    return halfSeconds;
  }
  if (!calc.isClockRunning) {
    return calc.currentMatchSecond;
  }

  const lastStartEv = [...sorted]
    .reverse()
    .find((e) => e.type === 'MATCH_START' || e.type === 'CLOCK_RESUME' || e.type === 'SECOND_HALF_START');
  if (!lastStartEv) return calc.currentMatchSecond;

  const startMs = new Date(lastStartEv.realTimestamp).getTime();
  const elapsedSec = Number.isFinite(startMs)
    ? Math.max(0, (nowMs - startMs) / 1000) * speedMultiplier
    : 0;
  const limit = hasSecondHalfStart ? totalMatchSeconds : halfSeconds;
  return Math.min(limit, Math.max(calc.currentMatchSecond, lastStartEv.matchSecond + elapsedSec));
}

/**
 * Motor de cálculo de minutaje efectivo basado en eventos.
 * Procesa la secuencia ordenada de eventos inmutables.
 */
export function calculateMinutesFromEvents(
  events: MatchEvent[],
  starters: string[] = [],
  currentSecond?: number
): CalculationResult {
  const sortedEvents = sortMatchEvents(events);

  const playerSeconds: Record<string, number> = {};
  const activeEntrySecond: Record<string, number> = {};
  const activeOnPitch = new Set<string>();

  let isClockRunning = false;
  let currentMatchSecond = 0;

  for (const ev of sortedEvents) {
    currentMatchSecond = Math.max(currentMatchSecond, ev.matchSecond);

    switch (ev.type) {
      case 'MATCH_START': {
        isClockRunning = true;
        // Los titulares iniciales provienen del evento o del argumento fallback
        const initial = (ev.starterPlayerIds && ev.starterPlayerIds.length > 0)
          ? ev.starterPlayerIds
          : starters;
        for (const pid of initial) {
          activeOnPitch.add(pid);
          activeEntrySecond[pid] = ev.matchSecond;
        }
        break;
      }

      case 'CLOCK_PAUSE': {
        if (isClockRunning) {
          // Congela los tramos hasta la reanudación
          for (const pid of activeOnPitch) {
            const entered = activeEntrySecond[pid] ?? ev.matchSecond;
            const delta = Math.max(0, ev.matchSecond - entered);
            playerSeconds[pid] = (playerSeconds[pid] || 0) + delta;
            activeEntrySecond[pid] = ev.matchSecond;
          }
          isClockRunning = false;
        }
        break;
      }

      case 'CLOCK_RESUME': {
        isClockRunning = true;
        for (const pid of activeOnPitch) {
          activeEntrySecond[pid] = ev.matchSecond;
        }
        break;
      }

      case 'SUBSTITUTION': {
        const outId = ev.playerOutId;
        const inId = ev.playerInId;

        // Jugador que sale
        if (outId && activeOnPitch.has(outId)) {
          if (isClockRunning) {
            const entered = activeEntrySecond[outId] ?? ev.matchSecond;
            const delta = Math.max(0, ev.matchSecond - entered);
            playerSeconds[outId] = (playerSeconds[outId] || 0) + delta;
          }
          activeOnPitch.delete(outId);
          delete activeEntrySecond[outId];
        }

        // Jugador que entra
        if (inId) {
          activeOnPitch.add(inId);
          activeEntrySecond[inId] = ev.matchSecond;
        }
        break;
      }

      case 'HALF_END': {
        if (isClockRunning) {
          for (const pid of activeOnPitch) {
            const entered = activeEntrySecond[pid] ?? ev.matchSecond;
            const delta = Math.max(0, ev.matchSecond - entered);
            playerSeconds[pid] = (playerSeconds[pid] || 0) + delta;
          }
          isClockRunning = false;
        }
        break;
      }

      case 'SECOND_HALF_START': {
        isClockRunning = true;
        for (const pid of activeOnPitch) {
          activeEntrySecond[pid] = ev.matchSecond;
        }
        break;
      }

      case 'MATCH_END': {
        if (isClockRunning) {
          for (const pid of activeOnPitch) {
            const entered = activeEntrySecond[pid] ?? ev.matchSecond;
            const delta = Math.max(0, ev.matchSecond - entered);
            playerSeconds[pid] = (playerSeconds[pid] || 0) + delta;
          }
          isClockRunning = false;
        }
        break;
      }

      default:
        // Goles u otros eventos no alteran los tramos directamente
        break;
    }
  }

  // Si el reloj está en marcha y se pasa el segundo actual, computar tiempo vivo transcurrido
  const liveEffectiveSeconds: Record<string, number> = { ...playerSeconds };
  if (isClockRunning && currentSecond !== undefined && currentSecond > currentMatchSecond) {
    for (const pid of activeOnPitch) {
      const entered = activeEntrySecond[pid] ?? currentMatchSecond;
      const delta = Math.max(0, currentSecond - entered);
      liveEffectiveSeconds[pid] = (liveEffectiveSeconds[pid] || 0) + delta;
    }
    currentMatchSecond = currentSecond;
  }

  // Redondear a minutos reglamentarios enteros
  const playerMinutes: Record<string, number> = {};
  for (const [pid, secs] of Object.entries(liveEffectiveSeconds)) {
    playerMinutes[pid] = Math.round(secs / 60);
  }

  return {
    playerSeconds: liveEffectiveSeconds,
    playerMinutes,
    activeOnPitch,
    currentMatchSecond,
    isClockRunning,
  };
}

/**
 * Métricas estadísticas oficiales de un jugador
 */
export function calculatePlayerKPIs(
  playerId: string,
  matches: Array<{ id?: string; date?: string; records: Record<string, MatchPlayerRecord>; isFinished: boolean }>,
  attendance: Array<{ playerId: string; sessionId?: string; status: 'S' | 'A' | 'N' }>,
  matchDurationMinutes: number
) {
  const linkedId = getLinkedPlayerId(playerId);

  // Partidos en los que fue convocado / con registro (soporta jugadores con doble equipo)
  const getPlayerRecord = (m: { records: Record<string, MatchPlayerRecord> }) =>
    m.records[playerId] || (linkedId ? m.records[linkedId] : undefined);

  const relevantMatches = matches
    .filter((match) => isMatchIncludedInMinuteStats(match, playerId))
    .filter((m) => {
      const rec = getPlayerRecord(m);
      return rec && (rec.status === 'J' || rec.status === 'X');
    });

  const playedMatches = relevantMatches.filter((m) => getPlayerRecord(m)?.status === 'J');
  const starterMatches = playedMatches.filter((m) => getPlayerRecord(m)?.isStarter);

  const totalMinutes = playedMatches.reduce(
    (acc, m) => acc + (getPlayerRecord(m)?.minutes || 0),
    0
  );

  const countPlayed = playedMatches.length;
  const averageMinutesPerMatch = countPlayed > 0 ? totalMinutes / countPlayed : 0;
  const percentMatchTime =
    countPlayed > 0 && matchDurationMinutes > 0
      ? totalMinutes / (countPlayed * matchDurationMinutes)
      : 0;

  // Asistencia a entrenos (solo sobre sesiones registradas):
  // Agrupación por fecha de sesión para jugadores en doble equipo (evita que las faltas cuenten por dos)
  const targetPlayerIds = new Set(linkedId ? [playerId, linkedId] : [playerId]);
  const statisticalAttendance = attendance.filter((record) => (
    targetPlayerIds.has(record.playerId) && isAttendanceIncludedInStats(record)
  ));

  // Deduplicación por fecha de sesión:
  // Si en una fecha el jugador asistió ('S') en cualquiera de las sesiones -> cuenta como 'S' (asistió)
  // Si en una fecha no asistió, solo cuenta como 1 falta (avisada 'A' si avisó en alguna, o sin avisar 'N')
  const statusByDate = new Map<string, 'S' | 'A' | 'N'>();
  for (const record of statisticalAttendance) {
    const date = record.sessionId?.match(/\d{4}-\d{2}-\d{2}$/)?.[0] || record.sessionId || 'unknown';
    const current = statusByDate.get(date);
    if (!current) {
      statusByDate.set(date, record.status);
    } else if (record.status === 'S') {
      statusByDate.set(date, 'S'); // 'S' prima: si entrenó en uno de sus equipos, asistió
    } else if (current === 'N' && record.status === 'A') {
      statusByDate.set(date, 'A'); // Si avisó en alguno, computa como falta avisada
    }
  }

  const dedupedStatuses = Array.from(statusByDate.values());
  const attended = dedupedStatuses.filter((a) => a === 'S').length;
  const excused = dedupedStatuses.filter((a) => a === 'A').length;
  const unexcused = dedupedStatuses.filter((a) => a === 'N').length;
  const totalSessions = attended + excused + unexcused;

  const attendancePercent = totalSessions > 0 ? attended / totalSessions : 0;

  return {
    matchesTotal: relevantMatches.length,
    matchesAttended: countPlayed,
    matchesAsStarter: starterMatches.length,
    totalMinutes,
    averageMinutesPerMatch,
    percentMatchTime,
    attendanceCount: {
      attended,
      excused,
      unexcused,
      totalSessions,
    },
    attendancePercent,
  };
}
