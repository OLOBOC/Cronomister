'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Match, Team, Player, UserProfile, MatchEvent, MatchPlayerRecord } from '@/types';
import {
  Play,
  Pause,
  ArrowRightLeft,
  Lock,
  Check,
  ChevronLeft,
  FastForward,
  Trophy,
  Coffee,
  AlertCircle,
  Users,
  UserX,
  UserCheck,
  ShieldAlert,
} from 'lucide-react';
import {
  acquireMatchLock,
  releaseMatchLock,
  appendMatchEvent,
  getMatchEvents,
  clearMatchEvents,
  updateMatch,
  getMatchHalfDuration,
  subscribeToStore,
  syncSharedDataFromCloud,
  flushCloudSync,
} from '@/lib/storage';
import { hasPermission } from '@/lib/permissions';
import { calculateMinutesFromEvents, recoverLiveClockSecond } from '@/lib/minuteEngine';

interface MatchLiveViewProps {
  match: Match;
  team: Team;
  players: Player[];
  currentUser: UserProfile;
  onExit: () => void;
  onFinishMatch: () => void;
}

export function MatchLiveView({
  match,
  team,
  players,
  currentUser,
  onExit,
  onFinishMatch,
}: MatchLiveViewProps) {
  const pitchCapacity = team.settings.playersOnPitch;
  const halfSeconds = getMatchHalfDuration(match, team) * 60;
  const totalMatchSeconds = halfSeconds * 2;

  const canControl = currentUser.role === 'admin' || hasPermission(currentUser, team.id, 'control_match');

  // Estado previo (setup) vs juego (live) vs descanso (break) vs finalizado (finished)
  const [phase, setPhase] = useState<'setup' | 'live' | 'break' | 'finished'>('setup');
  const [initialStarters, setInitialStarters] = useState<string[]>([]);
  const [pitchPlayers, setPitchPlayers] = useState<string[]>([]);
  const [bench, setBench] = useState<string[]>([]);
  const [uncalled, setUncalled] = useState<string[]>([]);

  // Control de bloqueo (Match Lock)
  const [hasLock, setHasLock] = useState(false);
  const [lockHolder, setLockHolder] = useState<string | null>(null);

  // Reloj y eventos
  const [events, setEvents] = useState<MatchEvent[]>([]);
  const [currentPeriod, setCurrentPeriod] = useState<1 | 2>(1);
  const [isClockRunning, setIsClockRunning] = useState(false);
  const [matchSecond, setMatchSecond] = useState(0);
  const [speedMultiplier, setSpeedMultiplier] = useState<number>(1);

  // Marcador
  const [scoreMareo, setScoreMareo] = useState(match.scoreMareo ?? 0);
  const [scoreRival, setScoreRival] = useState(match.scoreRival ?? 0);

  // Selección para sustitución en 2 toques (funciona tanto en directo como en el descanso)
  const [selectedPitchPlayerId, setSelectedPitchPlayerId] = useState<string | null>(null);

  // Modal para asignar goleador
  const [isGoalModalOpen, setIsGoalModalOpen] = useState(false);

  // Logs visuales
  const [eventLog, setEventLog] = useState<string[]>([]);

  // Referencias para el temporizador resistente a suspensión / apagado de pantalla y evitar resets de estado
  const lastTickTimeRef = useRef<number>(Date.now());
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const phaseRef = useRef<'setup' | 'live' | 'break' | 'finished'>(phase);
  const currentPeriodRef = useRef<1 | 2>(currentPeriod);
  const isClockRunningRef = useRef<boolean>(isClockRunning);
  const matchSecondRef = useRef<number>(matchSecond);
  const speedMultiplierRef = useRef<number>(speedMultiplier);
  const hasLockRef = useRef<boolean>(hasLock);
  const initialStartersRef = useRef<string[]>(initialStarters);
  const uncalledRef = useRef<string[]>(uncalled);
  const lastAppliedEventIdsRef = useRef<string>('');
  const periodEndTriggeredRef = useRef<1 | 2 | null>(null);
  const scoreMareoRef = useRef<number>(scoreMareo);
  const scoreRivalRef = useRef<number>(scoreRival);

  phaseRef.current = phase;
  currentPeriodRef.current = currentPeriod;
  isClockRunningRef.current = isClockRunning;
  speedMultiplierRef.current = speedMultiplier;
  hasLockRef.current = hasLock;
  initialStartersRef.current = initialStarters;
  uncalledRef.current = uncalled;
  scoreMareoRef.current = scoreMareo;
  scoreRivalRef.current = scoreRival;

  const addLog = (msg: string) => {
    setEventLog((prev) => [msg, ...prev.slice(0, 20)]);
  };

  const buildRecordsFromEvents = useCallback(
    (finalEvents: MatchEvent[], trueStarters: string[], finalSec: number, absentIds: string[]) => {
      const calc = calculateMinutesFromEvents(finalEvents, trueStarters, finalSec);
      const finalRecords: Record<string, MatchPlayerRecord> = {};
      players.forEach((p) => {
        if (absentIds.includes(p.id)) {
          finalRecords[p.id] = {
            playerId: p.id,
            status: 'X',
            isStarter: false,
            minutes: 0,
            source: 'direct',
          };
        } else {
          finalRecords[p.id] = {
            playerId: p.id,
            status: 'J',
            isStarter: trueStarters.includes(p.id),
            minutes: calc.playerMinutes[p.id] || 0,
            source: 'direct',
          };
        }
      });
      return finalRecords;
    },
    [players]
  );

  // Reconstrucción determinista del estado del partido a partir de la lista ordenada de eventos
  const applyEventsToState = useCallback(
    (loadedEvents: MatchEvent[]) => {
      // IMPORTANTE: Si la lista de eventos está vacía, el partido AÚN NO HA COMENZADO.
      // Jamás sobreescribir ni resetear la selección de titulares/ausentes que el usuario esté configurando.
      if (loadedEvents.length === 0) {
        return;
      }

      lastAppliedEventIdsRef.current = loadedEvents.map((e) => e.id).join('|');
      setEvents(loadedEvents);

      // Recuperar los ausentes desde match.records y estado actual para que nunca vuelvan al banquillo
      const absentFromRecords = Object.values(match.records || {})
        .filter((r) => r.status === 'X')
        .map((r) => r.playerId);
      const effectiveUncalled = Array.from(new Set([...uncalledRef.current, ...absentFromRecords]));
      if (effectiveUncalled.length !== uncalledRef.current.length) {
        uncalledRef.current = effectiveUncalled;
        setUncalled(effectiveUncalled);
      }

      // Recuperar los 5 titulares iniciales del evento MATCH_START si existe
      const startEv = loadedEvents.find((e) => e.type === 'MATCH_START');
      const startersFromRecords = Object.values(match.records || {})
        .filter((r) => r.isStarter && r.status === 'J')
        .map((r) => r.playerId);
      const startersFromEvent =
        startEv?.starterPlayerIds && startEv.starterPlayerIds.length > 0
          ? startEv.starterPlayerIds
          : initialStartersRef.current.length > 0
            ? initialStartersRef.current
            : startersFromRecords;

      if (startersFromEvent.length > 0) {
        initialStartersRef.current = startersFromEvent;
        setInitialStarters(startersFromEvent);
      }

      const calc = calculateMinutesFromEvents(loadedEvents, startersFromEvent);

      // Los jugadores actualmente en pista según la cadena de eventos
      const onPitchSet = new Set(calc.activeOnPitch);
      const currentOnPitch = Array.from(onPitchSet);

      // Garantizar que SIEMPRE haya exactamente pitchCapacity (5) jugadores en pista si hubo titulares
      if (currentOnPitch.length < pitchCapacity && startersFromEvent.length >= pitchCapacity) {
        for (const starterId of startersFromEvent) {
          if (!onPitchSet.has(starterId) && currentOnPitch.length < pitchCapacity) {
            currentOnPitch.push(starterId);
            onPitchSet.add(starterId);
          }
        }
      }

      setPitchPlayers(currentOnPitch);
      setBench(
        players
          .filter((p) => !onPitchSet.has(p.id) && !effectiveUncalled.includes(p.id))
          .map((p) => p.id)
      );

      const hasMatchEnd = loadedEvents.some((e) => e.type === 'MATCH_END');
      const hasSecondHalfStart = loadedEvents.some((e) => e.type === 'SECOND_HALF_START');
      const hasHalfEnd = loadedEvents.some((e) => e.type === 'HALF_END');

      if (hasMatchEnd) {
        const endSec = Math.min(totalMatchSeconds, calc.currentMatchSecond);
        phaseRef.current = 'finished';
        currentPeriodRef.current = 2;
        isClockRunningRef.current = false;
        matchSecondRef.current = endSec;
        setPhase('finished');
        setCurrentPeriod(2);
        setIsClockRunning(false);
        setMatchSecond(endSec);
      } else if (hasSecondHalfStart) {
        const shouldKeepLocalClock =
          hasLockRef.current &&
          isClockRunningRef.current &&
          phaseRef.current === 'live' &&
          currentPeriodRef.current === 2;
        const nextSec = calc.isClockRunning
          ? shouldKeepLocalClock
            ? Math.max(matchSecondRef.current, calc.currentMatchSecond)
            : recoverLiveClockSecond(loadedEvents, halfSeconds, totalMatchSeconds, Date.now(), speedMultiplierRef.current)
          : calc.currentMatchSecond;
        phaseRef.current = 'live';
        currentPeriodRef.current = 2;
        isClockRunningRef.current = calc.isClockRunning;
        matchSecondRef.current = nextSec;
        setPhase('live');
        setCurrentPeriod(2);
        setIsClockRunning(calc.isClockRunning);
        setMatchSecond(nextSec);
      } else if (hasHalfEnd) {
        phaseRef.current = 'break';
        currentPeriodRef.current = 1;
        isClockRunningRef.current = false;
        matchSecondRef.current = halfSeconds;
        setPhase('break');
        setCurrentPeriod(1);
        setIsClockRunning(false);
        setMatchSecond(halfSeconds);
      } else {
        const shouldKeepLocalClock =
          hasLockRef.current &&
          isClockRunningRef.current &&
          phaseRef.current === 'live' &&
          currentPeriodRef.current === 1;
        const nextSec = calc.isClockRunning
          ? shouldKeepLocalClock
            ? Math.max(matchSecondRef.current, calc.currentMatchSecond)
            : recoverLiveClockSecond(loadedEvents, halfSeconds, totalMatchSeconds, Date.now(), speedMultiplierRef.current)
          : calc.currentMatchSecond;
        phaseRef.current = 'live';
        currentPeriodRef.current = 1;
        isClockRunningRef.current = calc.isClockRunning;
        matchSecondRef.current = nextSec;
        setPhase('live');
        setCurrentPeriod(1);
        setIsClockRunning(calc.isClockRunning);
        setMatchSecond(nextSec);
      }

      // Contar goles mareo y rival desde eventos para consistencia multiusuario
      const mareoGoals = loadedEvents.filter((e) => e.type === 'GOAL_MAREO').length;
      const rivalGoals = loadedEvents.filter((e) => e.type === 'GOAL_RIVAL').length;
      if (mareoGoals > 0 || rivalGoals > 0) {
        scoreMareoRef.current = mareoGoals;
        scoreRivalRef.current = rivalGoals;
        setScoreMareo(mareoGoals);
        setScoreRival(rivalGoals);
      }
    },
    [halfSeconds, match.records, pitchCapacity, players, totalMatchSeconds]
  );

  const tryAcquireLock = (force = false) => {
    const res = acquireMatchLock(match.id, force);
    if (res.success) {
      hasLockRef.current = true;
      setHasLock(true);
      setLockHolder(null);
    } else {
      hasLockRef.current = false;
      setHasLock(false);
      setLockHolder(res.holderName || 'otro delegado');
    }
  };

  const handleTakeControl = () => {
    if (canControl) {
      tryAcquireLock(true);
      addLog(`Control del partido asignado a ${currentUser.name}`);
    }
  };

  // 1. Inicialización de estado y recuperación de convocatoria previa (records si existen)
  useEffect(() => {
    lastAppliedEventIdsRef.current = '';
    periodEndTriggeredRef.current = null;

    const existingRecords = match.records || {};
    const recoveredUncalled: string[] = [];
    const recoveredPitch: string[] = [];

    players.forEach((p) => {
      const rec = existingRecords[p.id];
      if (rec?.status === 'X') {
        recoveredUncalled.push(p.id);
      } else if (rec?.isStarter) {
        recoveredPitch.push(p.id);
      }
    });

    uncalledRef.current = recoveredUncalled;
    setUncalled(recoveredUncalled);

    const initialEvents = getMatchEvents(match.id);
    if (initialEvents.length > 0) {
      applyEventsToState(initialEvents);
    } else {
      const validPitch = recoveredPitch.slice(0, pitchCapacity);
      setPitchPlayers(validPitch);
      setBench(
        players
          .filter((p) => !validPitch.includes(p.id) && !recoveredUncalled.includes(p.id))
          .map((p) => p.id)
      );
      phaseRef.current = 'setup';
      currentPeriodRef.current = 1;
      isClockRunningRef.current = false;
      matchSecondRef.current = 0;
      setPhase('setup');
      setCurrentPeriod(1);
      setIsClockRunning(false);
      setMatchSecond(0);
    }

    tryAcquireLock(false);

    // Heartbeat para renovar el lease de bloqueo
    const heartbeat = setInterval(() => {
      tryAcquireLock(false);
    }, 12000);

    // Suscripción al store local: SOLO aplica si la secuencia de eventos realmente cambió (evita reiniciar el reloj)
    const unsubscribeStore = subscribeToStore(() => {
      const refreshedEvents = getMatchEvents(match.id);
      const eventIdsKey = refreshedEvents.map((e) => e.id).join('|');
      if (refreshedEvents.length > 0 && eventIdsKey !== lastAppliedEventIdsRef.current) {
        applyEventsToState(refreshedEvents);
      }
    });

    return () => {
      clearInterval(heartbeat);
      unsubscribeStore();
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [match.id]);

  // Sondeo periódico a Supabase SOLO mientras el partido esté en juego o descanso
  useEffect(() => {
    if (phase !== 'live' && phase !== 'break') return;
    const intervalMs = hasLock ? 6000 : 3000;

    const cloudPollInterval = setInterval(() => {
      syncSharedDataFromCloud(team.id).catch(() => {});
    }, intervalMs);

    return () => clearInterval(cloudPollInterval);
  }, [phase, hasLock, team.id]);

  // Formateador MM:SS
  const formatTime = (secs: number) => {
    const clamped = Math.max(0, Math.floor(secs));
    const m = Math.floor(clamped / 60);
    const s = Math.floor(clamped % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  // 2. Loop del cronómetro con compensación de Date.now() para resistir bloqueo/suspensión de pantalla
  useEffect(() => {
    if (isClockRunning && hasLock && phase === 'live') {
      lastTickTimeRef.current = Date.now();

      timerRef.current = setInterval(() => {
        const now = Date.now();
        const deltaRealSeconds = ((now - lastTickTimeRef.current) / 1000) * speedMultiplierRef.current;
        lastTickTimeRef.current = now;

        const limit = currentPeriodRef.current === 1 ? halfSeconds : totalMatchSeconds;
        const next = Math.min(limit, matchSecondRef.current + deltaRealSeconds);
        matchSecondRef.current = next;
        setMatchSecond(next);

        if (next >= limit) {
          if (currentPeriodRef.current === 1 && periodEndTriggeredRef.current !== 1) {
            periodEndTriggeredRef.current = 1;
            handleHalfEnd(limit);
          } else if (currentPeriodRef.current === 2 && periodEndTriggeredRef.current !== 2) {
            periodEndTriggeredRef.current = 2;
            handleMatchTimeFinished(limit);
          }
        }
      }, 200);
    } else if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }

    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isClockRunning, currentPeriod, phase, hasLock, halfSeconds, totalMatchSeconds]);

  // Guardar en caliente la convocatoria y alineación en match.records durante la previa
  const persistPreMatchSetup = (nextPitch: string[], nextUncalled: string[]) => {
    const preRecords: Record<string, MatchPlayerRecord> = { ...(match.records || {}) };
    players.forEach((p) => {
      if (nextUncalled.includes(p.id)) {
        preRecords[p.id] = {
          playerId: p.id,
          status: 'X',
          isStarter: false,
          minutes: 0,
          source: 'manual',
        };
      } else {
        preRecords[p.id] = {
          playerId: p.id,
          status: 'J',
          isStarter: nextPitch.includes(p.id),
          minutes: 0,
          source: 'manual',
        };
      }
    });
    try {
      updateMatch(match.id, { records: preRecords });
    } catch (err) {
      console.warn('No se pudo persistir la previa del partido:', err);
    }
  };

  // Alternar titular en pista (Setup previo)
  const toggleStarter = (playerId: string) => {
    if (uncalled.includes(playerId)) {
      alert('Este jugador está marcado como ausente (no vino). Pulsa "Asistió" para incluirlo antes de ponerlo de titular.');
      return;
    }

    let nextPitch: string[];
    let nextBench: string[];

    if (pitchPlayers.includes(playerId)) {
      nextPitch = pitchPlayers.filter((id) => id !== playerId);
      nextBench = [...bench, playerId];
    } else {
      if (pitchPlayers.length >= pitchCapacity) {
        alert(`Solo puede haber ${pitchCapacity} jugadores titulares en pista.`);
        return;
      }
      nextPitch = [...pitchPlayers, playerId];
      nextBench = bench.filter((id) => id !== playerId);
    }

    setPitchPlayers(nextPitch);
    setBench(nextBench);
    persistPreMatchSetup(nextPitch, uncalled);
  };

  // Alternar jugador no vino / ausente (Setup previo)
  const toggleUncalled = (playerId: string) => {
    let nextPitch = pitchPlayers;
    let nextBench = bench;
    let nextUncalled: string[];

    if (uncalled.includes(playerId)) {
      // Pasa a disponible en banquillo
      nextUncalled = uncalled.filter((id) => id !== playerId);
      nextBench = [...bench, playerId];
    } else {
      // Se marca como no vino
      nextUncalled = [...uncalled, playerId];
      nextPitch = pitchPlayers.filter((id) => id !== playerId);
      nextBench = bench.filter((id) => id !== playerId);
    }

    uncalledRef.current = nextUncalled;
    setPitchPlayers(nextPitch);
    setBench(nextBench);
    setUncalled(nextUncalled);
    persistPreMatchSetup(nextPitch, nextUncalled);
  };

  // Pitido inicial del árbitro: inicio oficial del partido
  const handleStartMatch = () => {
    if (!hasLock) {
      alert('No tienes el control del cronómetro. Pulsa "Tomar control" para iniciar el partido.');
      return;
    }

    if (pitchPlayers.length !== pitchCapacity) {
      alert(`Debes seleccionar exactamente ${pitchCapacity} jugadores titulares para comenzar el partido.`);
      return;
    }

    if (getMatchEvents(match.id).some((e) => e.type === 'MATCH_START')) {
      return;
    }

    const selectedStarters = [...pitchPlayers];
    initialStartersRef.current = selectedStarters;
    setInitialStarters(selectedStarters);

    // Guardar pre-registros oficiales con status 'X' para ausentes y 'J' para los que vinieron
    persistPreMatchSetup(selectedStarters, uncalledRef.current);

    periodEndTriggeredRef.current = null;
    lastTickTimeRef.current = Date.now();
    matchSecondRef.current = 0;
    currentPeriodRef.current = 1;
    isClockRunningRef.current = true;
    phaseRef.current = 'live';

    const ev = appendMatchEvent({
      matchId: match.id,
      period: 1,
      type: 'MATCH_START',
      starterPlayerIds: selectedStarters,
      matchSecond: 0,
      comment: 'Inicio del partido',
    });

    setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
    setMatchSecond(0);
    setCurrentPeriod(1);
    setIsClockRunning(true);
    setPhase('live');
    addLog('00:00 · ¡Comienza el partido!');
    flushCloudSync().catch(() => {});
  };

  // Permite volver a setup si el reloj sigue en 00:00 pausado y sin cambios/goles
  const canResetToSetup =
    phase === 'live' &&
    !isClockRunning &&
    Math.floor(matchSecond) === 0 &&
    events.filter((ev) => ev.type !== 'MATCH_START' && ev.type !== 'CLOCK_PAUSE' && ev.type !== 'CLOCK_RESUME').length === 0;

  const handleResetToSetup = () => {
    clearMatchEvents(match.id);
    lastAppliedEventIdsRef.current = '';
    periodEndTriggeredRef.current = null;
    phaseRef.current = 'setup';
    isClockRunningRef.current = false;
    matchSecondRef.current = 0;
    setPhase('setup');
    setIsClockRunning(false);
    setMatchSecond(0);
    setEvents([]);
    addLog('↩️ Vuelta a configuración de alineación inicial');
    flushCloudSync().catch(() => {});
  };

  const handleToggleClock = () => {
    if (!hasLock) return;

    const sec = Math.floor(matchSecondRef.current);
    if (isClockRunningRef.current) {
      // Pausa del cronómetro (por lesión o tiempo muerto)
      isClockRunningRef.current = false;
      setIsClockRunning(false);
      const ev = appendMatchEvent({
        matchId: match.id,
        period: currentPeriodRef.current,
        type: 'CLOCK_PAUSE',
        matchSecond: sec,
        comment: 'Pausa del cronómetro',
      });
      setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
      addLog(`${formatTime(sec)} · Reloj pausado`);
    } else {
      // Reanudación del cronómetro
      lastTickTimeRef.current = Date.now();
      isClockRunningRef.current = true;
      setIsClockRunning(true);
      const ev = appendMatchEvent({
        matchId: match.id,
        period: currentPeriodRef.current,
        type: 'CLOCK_RESUME',
        matchSecond: sec,
        comment: 'Reanudación del cronómetro',
      });
      setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
      addLog(`${formatTime(sec)} · Reloj en marcha`);
    }
    flushCloudSync().catch(() => {});
  };

  // Pitido de fin de la 1ª parte (se detiene automáticamente al descanso)
  const handleHalfEnd = (sec: number) => {
    if (getMatchEvents(match.id).some((e) => e.type === 'HALF_END')) return;
    isClockRunningRef.current = false;
    phaseRef.current = 'break';
    matchSecondRef.current = sec;
    setIsClockRunning(false);
    setPhase('break');
    setMatchSecond(sec);
    const ev = appendMatchEvent({
      matchId: match.id,
      period: 1,
      type: 'HALF_END',
      matchSecond: sec,
      comment: 'Fin de la 1ª parte (Descanso)',
    });
    setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
    addLog(`${formatTime(sec)} · Descanso (Fin 1ª parte). El reloj se ha detenido y puedes hacer cambios.`);
    flushCloudSync().catch(() => {});
  };

  // Pitido de inicio de la 2ª parte: reanudación con los 5 jugadores elegidos
  const handleStartSecondHalf = () => {
    if (!hasLock) return;
    if (pitchPlayers.length !== pitchCapacity) {
      alert(`Debe haber exactamente ${pitchCapacity} jugadores en pista para iniciar la segunda parte.`);
      return;
    }
    if (getMatchEvents(match.id).some((e) => e.type === 'SECOND_HALF_START')) return;

    periodEndTriggeredRef.current = null;
    lastTickTimeRef.current = Date.now();
    currentPeriodRef.current = 2;
    phaseRef.current = 'live';
    matchSecondRef.current = halfSeconds;
    isClockRunningRef.current = true;

    setCurrentPeriod(2);
    setPhase('live');
    setMatchSecond(halfSeconds);
    setIsClockRunning(true);

    const ev = appendMatchEvent({
      matchId: match.id,
      period: 2,
      type: 'SECOND_HALF_START',
      matchSecond: halfSeconds,
      comment: 'Inicio de la 2ª parte',
    });

    setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
    addLog(`${formatTime(halfSeconds)} · ¡Comienza la 2ª parte!`);
    flushCloudSync().catch(() => {});
  };

  // Guarda el acta definitiva a partir de la lista de eventos
  const persistFinishedMatch = (finalEvents: MatchEvent[], finalSec: number) => {
    const startEv = finalEvents.find((e) => e.type === 'MATCH_START');
    const trueStarters =
      startEv?.starterPlayerIds && startEv.starterPlayerIds.length > 0
        ? startEv.starterPlayerIds
        : initialStartersRef.current;

    const finalRecords = buildRecordsFromEvents(finalEvents, trueStarters, finalSec, uncalledRef.current);

    updateMatch(match.id, {
      scoreMareo: scoreMareoRef.current,
      scoreRival: scoreRivalRef.current,
      status: 'finished',
      records: finalRecords,
    });
  };

  // Fin reglamentario del partido: se detiene automáticamente y guarda acta al momento
  const handleMatchTimeFinished = (sec: number) => {
    const existingEvents = getMatchEvents(match.id);
    if (existingEvents.some((e) => e.type === 'MATCH_END')) return;

    isClockRunningRef.current = false;
    phaseRef.current = 'finished';
    matchSecondRef.current = sec;
    setIsClockRunning(false);
    setPhase('finished');
    setMatchSecond(sec);

    const ev = appendMatchEvent({
      matchId: match.id,
      period: 2,
      type: 'MATCH_END',
      matchSecond: sec,
      comment: 'Fin reglamentario del partido',
    });
    const nextEvents = [...existingEvents, ev];
    setEvents(nextEvents);
    try {
      persistFinishedMatch(nextEvents, sec);
    } catch (err) {
      console.error('Error guardando acta al finalizar el tiempo:', err);
    }
    addLog(`${formatTime(sec)} · Fin del partido · Acta guardada`);
    flushCloudSync().catch(() => {});
  };

  // Sustitución en 2 toques:
  // 1. Tocar al jugador en pista que sale
  // 2. Tocar al jugador del banquillo que entra
  // Totalmente operativo tanto durante el juego como en el descanso
  const handlePitchPlayerTap = (playerId: string) => {
    if (!hasLock) return;

    if (selectedPitchPlayerId === playerId) {
      setSelectedPitchPlayerId(null);
    } else {
      setSelectedPitchPlayerId(playerId);
    }
  };

  const handleBenchPlayerTap = (benchPlayerId: string) => {
    if (!hasLock) return;
    if (!selectedPitchPlayerId) {
      alert('Toca primero al jugador de la pista que va a salir.');
      return;
    }

    const outPlayer = players.find((p) => p.id === selectedPitchPlayerId);
    const inPlayer = players.find((p) => p.id === benchPlayerId);

    const currentSec = Math.floor(matchSecondRef.current);
    const isAtBreak = phaseRef.current === 'break';
    const periodForSub = isAtBreak ? 2 : currentPeriodRef.current;

    const ev = appendMatchEvent({
      matchId: match.id,
      period: periodForSub,
      type: 'SUBSTITUTION',
      playerOutId: selectedPitchPlayerId,
      playerInId: benchPlayerId,
      matchSecond: currentSec,
      comment: isAtBreak
        ? `Cambio al descanso: Sale ${outPlayer?.firstName}, entra ${inPlayer?.firstName}`
        : `Sale ${outPlayer?.firstName}, entra ${inPlayer?.firstName}`,
    });

    setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));

    // Actualizar pista y banquillo preservando ESTRICTAMENTE los 5 jugadores
    setPitchPlayers((prev) => prev.map((id) => (id === selectedPitchPlayerId ? benchPlayerId : id)));
    setBench((prev) => prev.map((id) => (id === benchPlayerId ? selectedPitchPlayerId : id)));

    addLog(
      `${formatTime(currentSec)} · ${isAtBreak ? 'Cambio al descanso' : 'Cambio'
      }: Sale ${outPlayer?.firstName}, entra ${inPlayer?.firstName}`
    );
    setSelectedPitchPlayerId(null);
    flushCloudSync().catch(() => {});
  };

  // Gestión de goles
  const handleGoal = (side: 'mareo' | 'rival') => {
    if (!hasLock) return;
    if (side === 'mareo') {
      setIsGoalModalOpen(true);
    } else {
      // Gol rival directo
      const nextScore = scoreRivalRef.current + 1;
      scoreRivalRef.current = nextScore;
      setScoreRival(nextScore);
      const sec = Math.floor(matchSecondRef.current);
      const ev = appendMatchEvent({
        matchId: match.id,
        period: currentPeriodRef.current,
        type: 'GOAL_RIVAL',
        matchSecond: sec,
        comment: 'Gol del rival',
      });
      setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
      addLog(`${formatTime(sec)} · Gol del rival (${scoreMareoRef.current} - ${nextScore})`);
      flushCloudSync().catch(() => {});
    }
  };

  const handleConfirmMareoGoal = (scorerId?: string) => {
    const nextScore = scoreMareoRef.current + 1;
    scoreMareoRef.current = nextScore;
    setScoreMareo(nextScore);
    const scorer = players.find((p) => p.id === scorerId);
    const sec = Math.floor(matchSecondRef.current);

    const ev = appendMatchEvent({
      matchId: match.id,
      period: currentPeriodRef.current,
      type: 'GOAL_MAREO',
      goalPlayerId: scorerId,
      matchSecond: sec,
      comment: scorer ? `Gol de ${scorer.fullName}` : 'Gol de Mareo',
    });

    setEvents((prev) => (prev.some((item) => item.id === ev.id) ? prev : [...prev, ev]));
    addLog(
      `${formatTime(sec)} · ¡Gol de Mareo! ${scorer ? scorer.firstName : ''} (${nextScore} - ${scoreRivalRef.current})`
    );
    setIsGoalModalOpen(false);
    flushCloudSync().catch(() => {});
  };

  // Finalizar y registrar cómputos en la base de datos
  const handleFinishAndSave = () => {
    if (!hasLock) return;

    let finalEvents = getMatchEvents(match.id);
    const hasEndEvent = finalEvents.some((e) => e.type === 'MATCH_END');
    const finalSec = Math.floor(matchSecondRef.current);

    if (!hasEndEvent) {
      isClockRunningRef.current = false;
      phaseRef.current = 'finished';
      setIsClockRunning(false);
      setPhase('finished');
      const endEv = appendMatchEvent({
        matchId: match.id,
        period: currentPeriodRef.current,
        type: 'MATCH_END',
        matchSecond: finalSec,
        comment: 'Fin reglamentario del partido',
      });
      finalEvents = [...finalEvents, endEv];
      setEvents(finalEvents);
      try {
        persistFinishedMatch(finalEvents, finalSec);
      } catch (err) {
        alert(err instanceof Error ? err.message : 'No se pudo guardar el acta del partido');
        return;
      }
    } else if (match.status !== 'finished') {
      try {
        persistFinishedMatch(finalEvents, finalSec);
      } catch (err) {
        alert(err instanceof Error ? err.message : 'No se pudo guardar el acta del partido');
        return;
      }
    }

    releaseMatchLock(match.id);
    flushCloudSync().catch(() => {});
    onFinishMatch();
  };

  // Minutaje en vivo dinámico con segundos acumulados en tiempo real
  const liveMinutesCalc = calculateMinutesFromEvents(
    events,
    initialStarters.length > 0 ? initialStarters : pitchPlayers,
    Math.floor(matchSecond)
  );

  // --- RENDER VISTA DE SETUP (PREVIA AL PARTIDO) ---
  if (phase === 'setup') {
    const isReadyToStart = pitchPlayers.length === pitchCapacity;

    return (
      <div className="space-y-4 animate-in fade-in">
        <button
          onClick={onExit}
          className="text-xs font-bold text-[var(--red)] flex items-center gap-1 hover:underline"
        >
          <ChevronLeft className="w-4 h-4" /> Cancelar y volver
        </button>

        {!hasLock && (
          <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 shrink-0 text-amber-600" />
              <span>
                <b>Control ocupado:</b> Partido gestionado por <b>{lockHolder}</b>.
              </span>
            </div>
            {canControl && (
              <button
                onClick={handleTakeControl}
                className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-extrabold rounded-xl shrink-0 text-xs shadow-xs"
              >
                Tomar control
              </button>
            )}
          </div>
        )}

        <div className="bg-[var(--card)] p-4 rounded-3xl border border-[var(--line)] shadow-xs space-y-4">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
            <div>
              <h2 className="text-xl font-extrabold tracking-tight">
                Convocatoria y Alineación
              </h2>
              <p className="text-xs text-[var(--mute)]">
                {match.matchType === 'tournament'
                  ? match.tournamentName || 'Torneo'
                  : match.matchType === 'friendly'
                    ? 'Amistoso'
                    : `Jornada ${match.round}`}{' '}
                · {match.isHome ? 'Mareo vs ' : ''}
                {match.rival}
                {!match.isHome ? ' vs Mareo' : ''} · Duración: 2 × {getMatchHalfDuration(match, team)} min
              </p>
            </div>
            <div className="text-right">
              <span
                className={`px-3 py-1 rounded-full text-xs font-extrabold inline-block ${
                  isReadyToStart
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                }`}
              >
                Titulares: {pitchPlayers.length}/{pitchCapacity}
              </span>
            </div>
          </div>

          <div className="p-3 bg-[var(--bg)] rounded-2xl border border-[var(--line)] text-xs text-[var(--mute)] space-y-1">
            <p className="font-semibold text-[var(--ink)]">
              Instrucciones de previa:
            </p>
            <ul className="list-disc list-inside space-y-0.5 text-[11px]">
              <li>Toca un jugador para pasarlo a <b>Titular en pista</b> (máximo {pitchCapacity}).</li>
              <li>Pulsa <b>&quot;No vino&quot;</b> en los niños ausentes para excluirlos del partido (no afectarán a sus estadísticas ni medias en PDF).</li>
            </ul>
          </div>

          {/* 1. SECCIÓN TITULARES */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs px-1">
              <span className="font-extrabold uppercase tracking-wider text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
                Titulares en Pista ({pitchPlayers.length} de {pitchCapacity})
              </span>
              {pitchPlayers.length < pitchCapacity && (
                <span className="font-bold text-amber-600 text-[11px]">
                  Faltan {pitchCapacity - pitchPlayers.length} por elegir
                </span>
              )}
            </div>

            {pitchPlayers.length === 0 ? (
              <div className="p-3 rounded-xl border border-dashed border-[var(--line)] text-center text-xs text-[var(--mute)]">
                Selecciona a los {pitchCapacity} jugadores que empezarán el partido.
              </div>
            ) : (
              <div className="space-y-1.5">
                {pitchPlayers.map((playerId) => {
                  const p = players.find((item) => item.id === playerId);
                  if (!p) return null;

                  return (
                    <div
                      key={p.id}
                      className="p-2.5 rounded-xl border-2 border-emerald-500 bg-emerald-500/10 flex items-center justify-between gap-2 transition-all"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-7 h-7 rounded-lg bg-emerald-600 text-white font-black text-xs flex items-center justify-center shrink-0">
                          {p.dorsal ?? '—'}
                        </span>
                        <div className="min-w-0">
                          <span className="font-bold text-xs block truncate text-[var(--ink)]">
                            {p.fullName}
                          </span>
                          {team.settings.showPositions && p.position && (
                            <span className="text-[10px] text-[var(--mute)]">{p.position}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => toggleStarter(p.id)}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[var(--card)] hover:bg-[var(--bg)] border border-[var(--line)] text-[var(--ink)]"
                        >
                          Al banquillo
                        </button>
                        <button
                          onClick={() => toggleUncalled(p.id)}
                          className="p-1 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 border border-transparent hover:border-rose-200"
                          title="Marcar como no vino"
                        >
                          <UserX className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. SECCIÓN BANQUILLO (CONVOCADOS DISPONIBLES) */}
          <div className="space-y-2 pt-2 border-t border-[var(--line)]">
            <div className="flex items-center justify-between text-xs px-1">
              <span className="font-extrabold uppercase tracking-wider text-[var(--mute)] flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" />
                Banquillo / Suplentes Disponibles ({bench.length})
              </span>
            </div>

            {bench.length === 0 ? (
              <div className="p-3 rounded-xl border border-dashed border-[var(--line)] text-center text-xs text-[var(--mute)]">
                No hay suplentes en banquillo.
              </div>
            ) : (
              <div className="space-y-1.5">
                {bench.map((playerId) => {
                  const p = players.find((item) => item.id === playerId);
                  if (!p) return null;

                  return (
                    <div
                      key={p.id}
                      className="p-2.5 rounded-xl border border-[var(--line)] bg-[var(--card)] flex items-center justify-between gap-2 hover:border-[var(--mute)] transition-all"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-7 h-7 rounded-lg bg-[var(--bg)] border border-[var(--line)] text-[var(--mute)] font-bold text-xs flex items-center justify-center shrink-0">
                          {p.dorsal ?? '—'}
                        </span>
                        <div className="min-w-0">
                          <span className="font-bold text-xs block truncate text-[var(--ink)]">
                            {p.fullName}
                          </span>
                          {team.settings.showPositions && p.position && (
                            <span className="text-[10px] text-[var(--mute)]">{p.position}</span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => toggleStarter(p.id)}
                          disabled={pitchPlayers.length >= pitchCapacity}
                          className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white shadow-xs"
                        >
                          Titular
                        </button>
                        <button
                          onClick={() => toggleUncalled(p.id)}
                          className="px-2 py-1 rounded-lg text-[11px] font-bold text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 border border-rose-200 dark:border-rose-900/50 flex items-center gap-1"
                        >
                          <UserX className="w-3.5 h-3.5" /> No vino
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 3. SECCIÓN NO VINIERON / AUSENTES */}
          <div className="space-y-2 pt-2 border-t border-[var(--line)]">
            <div className="flex items-center justify-between text-xs px-1">
              <span className="font-extrabold uppercase tracking-wider text-rose-700 dark:text-rose-400 flex items-center gap-1.5">
                <UserX className="w-3.5 h-3.5" />
                No Vinieron / Ausentes ({uncalled.length})
              </span>
              <span className="text-[10px] text-[var(--mute)]">No computan en actas ni promedios</span>
            </div>

            {uncalled.length === 0 ? (
              <p className="text-xs text-[var(--mute)] px-1 italic">
                Todos los jugadores están convocados al partido.
              </p>
            ) : (
              <div className="space-y-1.5">
                {uncalled.map((playerId) => {
                  const p = players.find((item) => item.id === playerId);
                  if (!p) return null;

                  return (
                    <div
                      key={p.id}
                      className="p-2.5 rounded-xl border border-rose-300 dark:border-rose-900/40 bg-rose-500/5 flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2.5 min-w-0 opacity-70">
                        <span className="w-7 h-7 rounded-lg bg-[var(--bg)] font-bold text-xs flex items-center justify-center shrink-0 text-rose-700">
                          {p.dorsal ?? '—'}
                        </span>
                        <div className="min-w-0">
                          <span className="font-bold text-xs block truncate line-through">
                            {p.fullName}
                          </span>
                          <span className="text-[10px] text-rose-600 font-semibold">Ausente</span>
                        </div>
                      </div>

                      <button
                        onClick={() => toggleUncalled(p.id)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-1 shadow-xs"
                      >
                        <UserCheck className="w-3.5 h-3.5" /> Asistió
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* BOTÓN PRINCIPAL DE INICIO DEL PARTIDO */}
          <div className="pt-2">
            {!isReadyToStart && (
              <p className="text-xs text-amber-700 dark:text-amber-300 font-bold mb-2 flex items-center justify-center gap-1">
                <AlertCircle className="w-4 h-4" />
                Debes seleccionar exactamente {pitchCapacity} titulares en pista (tienes {pitchPlayers.length}).
              </p>
            )}

            <button
              onClick={handleStartMatch}
              disabled={!hasLock || !isReadyToStart}
              className="w-full py-4 bg-[var(--red)] disabled:opacity-40 hover:bg-[var(--red-hover)] text-white font-black text-base rounded-2xl flex items-center justify-center gap-2 shadow-lg transition-all"
            >
              <Play className="w-5 h-5 fill-current" />
              <span>Pitar inicio del partido</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // --- RENDER VISTA EN DIRECTO / DESCANSO / FINALIZADO ---
  const selectedPitchPlayer = players.find((p) => p.id === selectedPitchPlayerId);

  return (
    <div className="space-y-4 animate-in fade-in pb-12">
      {/* Barra de control y estado de bloqueo */}
      {!hasLock ? (
        <div className="p-3 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-800 dark:text-amber-200 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="w-4 h-4 shrink-0 text-amber-600" />
            <span>
              <b>Modo espectador:</b> Cronómetro gestionado por <b>{lockHolder}</b>.
            </span>
          </div>
          {canControl && (
            <button
              onClick={handleTakeControl}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-extrabold rounded-xl shrink-0 text-xs shadow-xs"
            >
              Tomar control
            </button>
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between px-1 text-xs text-emerald-700 dark:text-emerald-300 font-bold">
          <span className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            Tienes el control del partido ({currentUser.name})
          </span>
          <button
            onClick={onExit}
            className="text-[var(--mute)] hover:text-[var(--ink)] font-semibold underline text-[11px]"
          >
            Minimizar vista
          </button>
        </div>
      )}

      {/* Banner especial durante el DESCANSO */}
      {phase === 'break' && (
        <div className="p-4 rounded-3xl bg-blue-500/10 border-2 border-blue-500/30 text-xs text-blue-900 dark:text-blue-200 space-y-2 animate-in fade-in">
          <div className="flex items-center gap-2 font-black text-sm text-blue-700 dark:text-blue-300">
            <Coffee className="w-5 h-5" />
            <span>Descanso Reglamentario ({formatTime(halfSeconds)})</span>
          </div>
          <p className="text-[11px] opacity-90 leading-relaxed">
            Los 5 jugadores de la primera parte están en pista. Puedes hacer cambios ahora tocando a quien sale y luego al que entra. Cuando el árbitro pite el inicio, pulsa <b>&quot;Pitar inicio 2ª parte&quot;</b> para reanudar el cronómetro.
          </p>
        </div>
      )}

      {/* Tarjeta principal del Cronómetro y Marcador */}
      <div className="bg-[var(--card)] p-4 rounded-3xl border border-[var(--line)] shadow-lg text-center space-y-3">
        {/* Marcador */}
        <div className="flex items-center justify-center gap-6">
          <div className="flex-1 text-right">
            <span className="text-xs font-bold text-[var(--mute)] block uppercase">Mareo</span>
            <span className="text-3xl font-black tracking-tight">{scoreMareo}</span>
          </div>
          <span className="text-xl font-bold text-[var(--mute)]">–</span>
          <div className="flex-1 text-left">
            <span className="text-xs font-bold text-[var(--mute)] block uppercase truncate">{match.rival}</span>
            <span className="text-3xl font-black tracking-tight">{scoreRival}</span>
          </div>
        </div>

        {/* Botones de Gol rápidos */}
        {hasLock && phase !== 'finished' && (
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              onClick={() => handleGoal('mareo')}
              className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs flex items-center gap-1.5 shadow-xs"
            >
              <Trophy className="w-3.5 h-3.5" /> + Gol Mareo
            </button>
            <button
              onClick={() => handleGoal('rival')}
              className="px-3.5 py-1.5 rounded-xl bg-[var(--ink)] text-[var(--bg)] hover:opacity-90 font-extrabold text-xs shadow-xs"
            >
              + Gol Rival
            </button>
          </div>
        )}

        {/* Reloj Digital Grande */}
        <div className="py-2">
          <div className="tabular-clock text-6xl font-black tracking-tight text-[var(--ink)]">
            {formatTime(matchSecond)}
          </div>
          <div className="text-xs font-bold text-[var(--mute)] mt-1 uppercase tracking-wider flex items-center justify-center gap-1.5">
            {phase === 'break' ? (
              <span className="text-blue-600 dark:text-blue-400 font-extrabold flex items-center gap-1">
                <Coffee className="w-3.5 h-3.5" /> Descanso reglamentario (2ª parte preparada)
              </span>
            ) : phase === 'finished' ? (
              <span className="text-emerald-600 font-extrabold">Partido finalizado · Acta guardada</span>
            ) : currentPeriod === 2 ? (
              <span>
                2ª Parte ({formatTime(Math.max(0, matchSecond - halfSeconds))} / {formatTime(halfSeconds)}) · {isClockRunning ? 'En juego (Tiempo corriendo)' : 'Parado'}
              </span>
            ) : (
              <span>
                1ª Parte · {isClockRunning ? 'En juego (Tiempo corriendo)' : 'Parado'}
              </span>
            )}
          </div>
        </div>

        {/* Controles de Cronómetro */}
        {hasLock && (
          <div className="flex items-center justify-center gap-2 pt-1">
            {phase === 'break' ? (
              <button
                onClick={handleStartSecondHalf}
                className="w-full py-3.5 bg-[var(--red)] hover:bg-[var(--red-hover)] text-white font-black text-sm rounded-xl flex items-center justify-center gap-2 shadow-md transition-all"
              >
                <Play className="w-4 h-4 fill-current" /> Pitar inicio 2ª parte
              </button>
            ) : phase === 'finished' ? (
              <button
                onClick={handleFinishAndSave}
                className="w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm rounded-xl flex items-center justify-center gap-2 shadow-md"
              >
                <Check className="w-5 h-5" /> Guardar y ver acta del partido
              </button>
            ) : (
              <>
                <button
                  onClick={handleToggleClock}
                  className={`flex-1 py-3 font-extrabold text-sm rounded-xl flex items-center justify-center gap-2 transition-all shadow-xs ${isClockRunning
                    ? 'bg-amber-500 text-white hover:bg-amber-600'
                    : 'bg-emerald-600 text-white hover:bg-emerald-700'
                    }`}
                >
                  {isClockRunning ? (
                    <>
                      <Pause className="w-4 h-4 fill-current" /> Pausar tiempo
                    </>
                  ) : (
                    <>
                      <Play className="w-4 h-4 fill-current" /> Reanudar tiempo
                    </>
                  )}
                </button>
                <button
                  onClick={handleFinishAndSave}
                  className="px-4 py-3 bg-[var(--bg)] border border-[var(--line)] hover:border-[var(--mute)] text-[var(--ink)] font-bold text-xs rounded-xl"
                >
                  Terminar partido
                </button>
              </>
            )}
          </div>
        )}

        {/* Botón para corregir alineación si se inició por error (reloj en 00:00 pausado) */}
        {canResetToSetup && hasLock && (
          <div className="pt-1 border-t border-[var(--line)]/40">
            <button
              onClick={handleResetToSetup}
              className="w-full py-2 text-xs font-bold rounded-xl border border-amber-400 text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 hover:bg-amber-100 dark:hover:bg-amber-950/60 flex items-center justify-center gap-1.5 transition-all"
            >
              ↩️ Corregir alineación inicial
            </button>
          </div>
        )}

        {/* Multiplicador de velocidad para pruebas de campo */}
        <div className="pt-2 border-t border-[var(--line)]/50 flex items-center justify-center gap-2 text-xs text-[var(--mute)]">
          <span className="flex items-center gap-1 font-semibold">
            <FastForward className="w-3.5 h-3.5" /> Modo test:
          </span>
          {[1, 30, 120].map((s) => (
            <button
              key={s}
              onClick={() => {
                lastTickTimeRef.current = Date.now();
                speedMultiplierRef.current = s;
                setSpeedMultiplier(s);
              }}
              className={`px-2 py-0.5 rounded-lg text-xs font-bold border transition-colors ${speedMultiplier === s
                ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)]'
                : 'bg-[var(--bg)] text-[var(--mute)] border-[var(--line)]'
                }`}
            >
              x{s}
            </button>
          ))}
        </div>
      </div>

      {/* Banner de cambio activo (Toque 1 en pista) */}
      {selectedPitchPlayer && (
        <div className="p-3.5 rounded-2xl bg-[var(--warnbg)] border-2 border-[var(--gold)] text-xs flex items-center justify-between gap-2 shadow-md animate-in slide-in-from-top-2">
          <div className="flex items-center gap-2 font-bold text-[var(--warn)]">
            <ArrowRightLeft className="w-4 h-4 animate-spin-slow" />
            <span>
              Sale: <b>{selectedPitchPlayer.fullName}</b>. Toca abajo al jugador que entra.
            </span>
          </div>
          <button
            onClick={() => setSelectedPitchPlayerId(null)}
            className="px-2.5 py-1 bg-black/10 hover:bg-black/20 rounded-lg font-bold"
          >
            Cancelar
          </button>
        </div>
      )}

      {/* Aviso si por cualquier motivo no hubiese exactamente 5 */}
      {pitchPlayers.length !== pitchCapacity && (
        <div className="p-3 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-rose-800 dark:text-rose-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
          <span>
            <b>Atención:</b> Hay {pitchPlayers.length} jugadores en pista (deben ser {pitchCapacity}). Toca a un jugador del banquillo para completar los 5.
          </span>
        </div>
      )}

      {/* Sección EN PISTA (Siempre 5 jugadores) */}
      <div>
        <div className="flex items-center justify-between text-xs text-[var(--mute)] px-1 mb-2">
          <span className="font-extrabold uppercase tracking-wider text-[var(--ink)] flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
            En Pista ({pitchPlayers.length} de {pitchCapacity})
          </span>
          <span className="text-[11px] font-semibold text-[var(--mute)]">
            {phase === 'break' ? 'Toca para sustituir al descanso' : 'Toca para sustituir en juego'}
          </span>
        </div>

        <div className="space-y-2">
          {pitchPlayers.map((playerId) => {
            const p = players.find((item) => item.id === playerId);
            if (!p) return null;

            const isSelected = selectedPitchPlayerId === playerId;
            const liveSec = liveMinutesCalc.playerSeconds[p.id] || 0;

            return (
              <button
                key={p.id}
                onClick={() => handlePitchPlayerTap(p.id)}
                className={`w-full p-3 rounded-2xl border-2 text-left flex items-center justify-between gap-3 transition-all ${isSelected
                  ? 'border-[var(--gold)] bg-[var(--warnbg)] shadow-md ring-2 ring-[var(--gold)]'
                  : 'border-emerald-500/60 bg-[var(--card)] hover:border-emerald-500 shadow-xs'
                  }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-8 h-8 rounded-xl bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-300 font-black text-xs flex items-center justify-center shrink-0">
                    {p.dorsal ?? '—'}
                  </span>
                  <div className="min-w-0">
                    <span className="font-bold text-sm block truncate">{p.fullName}</span>
                    {team.settings.showPositions && p.position && (
                      <span className="text-[11px] text-[var(--mute)]">{p.position}</span>
                    )}
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <span className="tabular-clock font-black text-sm text-emerald-700 dark:text-emerald-300">
                    {formatTime(liveSec)}
                  </span>
                  <span className="text-[10px] text-[var(--mute)] block">
                    ({Math.round(liveSec / 60)} min)
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Sección BANQUILLO */}
      <div>
        <div className="flex items-center justify-between text-xs text-[var(--mute)] px-1 mb-2">
          <span className="font-extrabold uppercase tracking-wider text-[var(--mute)] flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5" />
            Banquillo ({bench.length})
          </span>
          {selectedPitchPlayer && <span className="font-bold text-[var(--warn)]">Toca quien entra</span>}
        </div>

        <div className="space-y-2">
          {bench.map((playerId) => {
            const p = players.find((item) => item.id === playerId);
            if (!p) return null;

            const liveSec = liveMinutesCalc.playerSeconds[p.id] || 0;

            return (
              <button
                key={p.id}
                onClick={() => handleBenchPlayerTap(p.id)}
                className={`w-full p-3 rounded-2xl border text-left flex items-center justify-between gap-3 transition-all ${selectedPitchPlayer
                  ? 'border-amber-400 bg-amber-500/10 hover:bg-amber-500/20 cursor-pointer animate-pulse'
                  : 'border-[var(--line)] bg-[var(--card)] opacity-90'
                  }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-8 h-8 rounded-xl bg-[var(--bg)] border border-[var(--line)] text-[var(--mute)] font-bold text-xs flex items-center justify-center shrink-0">
                    {p.dorsal ?? '—'}
                  </span>
                  <div className="min-w-0">
                    <span className="font-bold text-sm block truncate">{p.fullName}</span>
                    {team.settings.showPositions && p.position && (
                      <span className="text-[11px] text-[var(--mute)]">{p.position}</span>
                    )}
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <span className="tabular-clock font-bold text-sm text-[var(--mute)]">
                    {formatTime(liveSec)}
                  </span>
                  <span className="text-[10px] text-[var(--mute)] block">
                    ({Math.round(liveSec / 60)} min)
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Sección NO VINIERON / AUSENTES (Informativa durante el partido) */}
      {uncalled.length > 0 && (
        <div className="p-3 bg-[var(--card)] rounded-2xl border border-[var(--line)] text-xs text-[var(--mute)]">
          <span className="font-bold block mb-1 text-rose-700 dark:text-rose-400 flex items-center gap-1">
            <ShieldAlert className="w-3.5 h-3.5" /> No vinieron a este partido ({uncalled.length}):
          </span>
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {uncalled.map((id) => {
              const p = players.find((item) => item.id === id);
              return p ? (
                <span
                  key={id}
                  className="px-2 py-0.5 rounded-lg bg-rose-500/10 text-rose-800 dark:text-rose-300 font-semibold text-[11px]"
                >
                  {p.firstName}
                </span>
              ) : null;
            })}
          </div>
        </div>
      )}

      {/* Registro de Últimos Movimientos */}
      {eventLog.length > 0 && (
        <div className="bg-[var(--card)] p-3.5 rounded-2xl border border-[var(--line)] shadow-xs">
          <span className="text-xs font-bold text-[var(--mute)] uppercase tracking-wider block mb-2">
            Registro en tiempo real
          </span>
          <div className="space-y-1 text-xs text-[var(--mute)] font-mono max-h-32 overflow-y-auto">
            {eventLog.map((log, idx) => (
              <div key={idx} className="truncate">
                {log}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Modal para asignar Goleador */}
      {isGoalModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150">
          <div className="bg-[var(--card)] text-[var(--ink)] w-full max-w-sm rounded-2xl p-5 shadow-2xl border border-[var(--line)]">
            <h3 className="font-extrabold text-base mb-1">¡Gol de Mareo!</h3>
            <p className="text-xs text-[var(--mute)] mb-3">¿Quién marcó el gol? (Opcional)</p>

            <div className="space-y-1.5 max-h-56 overflow-y-auto mb-3">
              {players
                .filter((p) => !uncalled.includes(p.id))
                .map((p) => (
                  <button
                    key={p.id}
                    onClick={() => handleConfirmMareoGoal(p.id)}
                    className="w-full p-2.5 rounded-xl border border-[var(--line)] bg-[var(--bg)] hover:border-emerald-500 text-left text-xs font-bold flex items-center justify-between"
                  >
                    <span>{p.fullName}</span>
                    {pitchPlayers.includes(p.id) && (
                      <span className="text-[10px] text-emerald-600 font-semibold">En pista</span>
                    )}
                  </button>
                ))}
            </div>

            <button
              onClick={() => handleConfirmMareoGoal(undefined)}
              className="w-full py-2 bg-[var(--ink)] text-[var(--bg)] rounded-xl text-xs font-bold hover:opacity-90"
            >
              Gol general sin asignar jugador
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
