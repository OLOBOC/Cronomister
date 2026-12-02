'use client';

import {
  Team,
  Player,
  TrainingSession,
  AttendanceRecord,
  Match,
  MatchEvent,
  MatchStatus,
  UserProfile,
  UserRole,
  AppNote,
  MatchPlayerRecord,
  ActivityLogEntry,
  UserPermissions,
} from '@/types';
import { getInitialSeedData, SEED_USERS } from './seed';
import { hasPermission, assertPermission, DEFAULT_DELEGATE_PERMISSIONS } from './permissions';
import { filterAttendanceForTeam } from './attendance';
import { getLinkedPlayerId } from './statsPolicy';
import { sortMatchEvents } from './minuteEngine';
import { supabase } from './supabase';

const STORAGE_KEYS = {
  TEAMS: 'cronomister_teams',
  PLAYERS: 'cronomister_players',
  SESSIONS: 'cronomister_sessions',
  ATTENDANCE: 'cronomister_attendance',
  MATCHES: 'cronomister_matches',
  EVENTS: 'cronomister_events',
  NOTES: 'cronomister_notes',
  CURRENT_USER_ID: 'cronomister_current_user_id',
  CURRENT_TEAM_ID: 'cronomister_current_team_id',
  USERS: 'cronomister_users',
  ACTIVITY_LOGS: 'cronomister_activity_logs',
};

// Event emitter para reactividad en componentes React sin dependencias externas pesadas
type Listener = () => void;
const listeners = new Set<Listener>();
const CLOUD_DATA_KEYS = new Set([
  STORAGE_KEYS.TEAMS,
  STORAGE_KEYS.PLAYERS,
  STORAGE_KEYS.SESSIONS,
  STORAGE_KEYS.ATTENDANCE,
  STORAGE_KEYS.MATCHES,
  STORAGE_KEYS.EVENTS,
  STORAGE_KEYS.NOTES,
  STORAGE_KEYS.ACTIVITY_LOGS,
]);
const CLOUD_STATE_FIELDS: Record<string, keyof TeamCloudState> = {
  [STORAGE_KEYS.TEAMS]: 'team',
  [STORAGE_KEYS.PLAYERS]: 'players',
  [STORAGE_KEYS.SESSIONS]: 'sessions',
  [STORAGE_KEYS.ATTENDANCE]: 'attendance',
  [STORAGE_KEYS.MATCHES]: 'matches',
  [STORAGE_KEYS.EVENTS]: 'events',
  [STORAGE_KEYS.NOTES]: 'notes',
  [STORAGE_KEYS.ACTIVITY_LOGS]: 'activityLogs',
};

let applyingCloudState = false;
let cloudSyncTimer: ReturnType<typeof setTimeout> | null = null;
let cloudSyncError: string | null = null;
let inFlightCloudSync: Promise<void> | null = null;
let cloudPullInProgress = false;
let localMutationVersion = 0;
const pendingCloudKeys = new Set<string>();

interface TeamCloudState {
  team?: Team;
  players?: Player[];
  sessions?: TrainingSession[];
  attendance?: AttendanceRecord[];
  matches?: Match[];
  events?: MatchEvent[];
  notes?: AppNote[];
  activityLogs?: ActivityLogEntry[];
}

function notify() {
  listeners.forEach((l) => {
    try {
      l();
    } catch (e) {
      console.error('Error in listener', e);
    }
  });
}

export function subscribeToStore(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCloudSyncError(): string | null {
  return cloudSyncError;
}

export function retryCloudSync(): void {
  const [pendingKey] = pendingCloudKeys;
  if (pendingKey) scheduleCloudSync(pendingKey);
}

let cachedAuthHeader: { token: string; expiresAt: number } | null = null;

export async function getCloudAuthHeaders(): Promise<Record<string, string>> {
  if (!supabase) throw new Error('Supabase no está configurado');
  const now = Date.now();
  if (cachedAuthHeader && cachedAuthHeader.expiresAt > now + 60000) {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cachedAuthHeader.token}`,
    };
  }
  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session?.access_token) {
    throw new Error('La sesión de Supabase ha caducado. Vuelve a iniciar sesión.');
  }
  const token = data.session.access_token;
  const expiresAt = data.session.expires_at ? data.session.expires_at * 1000 : now + 3600000;
  cachedAuthHeader = { token, expiresAt };
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

function getLocalTeamCloudState(teamId: string): TeamCloudState {
  const teams = getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);
  const players = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []).filter((item) => item.teamId === teamId);
  const sessions = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []).filter((item) => item.teamId === teamId);
  const matches = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []).filter((item) => item.teamId === teamId);
  const matchIds = new Set(matches.map((item) => item.id));
  const playerIds = new Set(players.map((item) => item.id));

  return {
    team: teams.find((item) => item.id === teamId),
    players,
    sessions,
    attendance: getFromStorage<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []).filter(
      (item) => playerIds.has(item.playerId)
    ),
    matches,
    events: getFromStorage<MatchEvent[]>(STORAGE_KEYS.EVENTS, []).filter((item) => matchIds.has(item.matchId)),
    notes: getFromStorage<AppNote[]>(STORAGE_KEYS.NOTES, []).filter((item) => item.teamId === teamId),
    activityLogs: getFromStorage<ActivityLogEntry[]>(STORAGE_KEYS.ACTIVITY_LOGS, []).filter(
      (item) => item.teamId === teamId || !item.teamId
    ),
  };
}

function mergeCloudCollection<T>(
  key: string,
  isCurrentTeamRecord: (record: T) => boolean,
  incoming: T[] | undefined
): boolean {
  if (!incoming) return false;
  const current = getFromStorage<T[]>(key, []);
  const untouched = current.filter((record) => !isCurrentTeamRecord(record));
  const next = [...untouched, ...incoming];
  if (JSON.stringify(current) === JSON.stringify(next)) return false;
  setLocalStorageWithoutCloudSync(key, next);
  return true;
}

function setLocalStorageWithoutCloudSync<T>(key: string, value: T): void {
  localStorage.setItem(key, JSON.stringify(value));
}

function applyTeamCloudState(teamId: string, state: TeamCloudState): boolean {
  let changed = false;
  const teams = getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);
  if (state.team) {
    const index = teams.findIndex((team) => team.id === teamId);
    const prevSerialized = index === -1 ? '' : JSON.stringify(teams[index]);
    if (index === -1) teams.push(state.team);
    else teams[index] = state.team;
    if (prevSerialized !== JSON.stringify(state.team)) {
      setLocalStorageWithoutCloudSync(STORAGE_KEYS.TEAMS, teams);
      changed = true;
    }
  }

  const previousPlayerIds = new Set(
    getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, [])
      .filter((item) => item.teamId === teamId)
      .map((item) => item.id)
  );
  const previousMatchIds = new Set(
    getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, [])
      .filter((item) => item.teamId === teamId)
      .map((item) => item.id)
  );
  if (mergeCloudCollection<Player>(STORAGE_KEYS.PLAYERS, (item) => item.teamId === teamId, state.players)) changed = true;
  if (mergeCloudCollection<TrainingSession>(STORAGE_KEYS.SESSIONS, (item) => item.teamId === teamId, state.sessions)) changed = true;
  const teamPlayerIds = new Set((state.players || []).map((item) => item.id));
  if (mergeCloudCollection<AttendanceRecord>(
    STORAGE_KEYS.ATTENDANCE,
    (item) => teamPlayerIds.has(item.playerId) || previousPlayerIds.has(item.playerId),
    state.attendance
  )) changed = true;
  if (mergeCloudCollection<Match>(STORAGE_KEYS.MATCHES, (item) => item.teamId === teamId, state.matches)) changed = true;
  const matchIds = new Set([...previousMatchIds, ...(state.matches || []).map((item) => item.id)]);
  if (mergeCloudCollection<MatchEvent>(STORAGE_KEYS.EVENTS, (item) => matchIds.has(item.matchId), state.events)) changed = true;
  if (mergeCloudCollection<AppNote>(STORAGE_KEYS.NOTES, (item) => item.teamId === teamId, state.notes)) changed = true;

  if (state.activityLogs) {
    const logs = getFromStorage<ActivityLogEntry[]>(STORAGE_KEYS.ACTIVITY_LOGS, []);
    const otherTeamLogs = logs.filter((log) => log.teamId !== teamId);
    const merged = new Map<string, ActivityLogEntry>();
    [...otherTeamLogs, ...state.activityLogs].forEach((log) => merged.set(log.id, log));
    const nextLogs = Array.from(merged.values());
    if (JSON.stringify(logs) !== JSON.stringify(nextLogs)) {
      setLocalStorageWithoutCloudSync(STORAGE_KEYS.ACTIVITY_LOGS, nextLogs);
      changed = true;
    }
  }
  return changed;
}

async function saveTeamCloudState(teamId: string, keys?: string[]): Promise<void> {
  const fullState = getLocalTeamCloudState(teamId);
  const state: TeamCloudState = {};
  if (!keys) {
    Object.assign(state, fullState);
  } else {
    keys.forEach((key) => {
      const field = CLOUD_STATE_FIELDS[key];
      if (field) Object.assign(state, { [field]: fullState[field] });
    });
  }
  const headers = await getCloudAuthHeaders();
  const response = await fetch('/api/shared-data', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ teamId, state }),
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    throw new Error(result.error || `No se pudieron guardar los datos del equipo ${teamId}`);
  }
}

async function persistLocalTeamStates(keys: string[]): Promise<void> {
  if (!supabase || typeof window === 'undefined') return;
  const user = getCurrentUser();
  const allTeams = getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);
  const teamIds = user.role === 'admin'
    ? allTeams.map((team) => team.id)
    : user.teamIds.filter((teamId) => allTeams.some((team) => team.id === teamId));
  await Promise.all(teamIds.map((teamId) => saveTeamCloudState(teamId, keys)));
}

export async function flushCloudSync(): Promise<void> {
  if (cloudSyncTimer) {
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = null;
  }
  if (inFlightCloudSync) {
    await inFlightCloudSync.catch(() => {});
  }
  while (pendingCloudKeys.size > 0) {
    const changedKeys = Array.from(pendingCloudKeys);
    pendingCloudKeys.clear();
    const syncPromise = persistLocalTeamStates(changedKeys)
      .then(() => {
        if (cloudSyncError) {
          cloudSyncError = null;
          notify();
        }
      })
      .catch((error: unknown) => {
        changedKeys.forEach((key) => pendingCloudKeys.add(key));
        cloudSyncError = error instanceof Error ? error.message : 'Error al guardar cambios en Supabase';
        console.error('[CloudSync] No se pudieron guardar los cambios compartidos:', error);
        notify();
        throw error;
      })
      .finally(() => {
        if (inFlightCloudSync === syncPromise) {
          inFlightCloudSync = null;
        }
      });
    inFlightCloudSync = syncPromise;
    try {
      await syncPromise;
    } catch {
      break;
    }
  }
}

function scheduleCloudSync(key: string): void {
  if (!supabase || applyingCloudState || typeof window === 'undefined') return;
  pendingCloudKeys.add(key);
  if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => {
    flushCloudSync().catch(() => {});
  }, 150);
}

// Helpers seguros para LocalStorage
function getFromStorage<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.warn(`Error reading ${key} from localStorage:`, err);
    return fallback;
  }
}

function setToStorage<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    if (CLOUD_DATA_KEYS.has(key) && !applyingCloudState) {
      localMutationVersion += 1;
    }
    notify();
    if (CLOUD_DATA_KEYS.has(key)) scheduleCloudSync(key);
  } catch (err) {
    console.error(`Error saving ${key} to localStorage:`, err);
  }
}

/**
 * Inicializa los datos semilla si el almacenamiento está vacío o actualiza al calendario oficial v2
 */
export function initStore() {
  if (typeof window === 'undefined') return;

  const STORE_VERSION = 'cronomister_v16_remove_seed_test_and_tournaments';
  const currentVersion = localStorage.getItem('cronomister_store_version');

  const existingTeams = localStorage.getItem(STORAGE_KEYS.TEAMS);
  if (!existingTeams || currentVersion !== STORE_VERSION) {
    const seed = getInitialSeedData();

    if (!existingTeams) {
      localStorage.setItem(STORAGE_KEYS.TEAMS, JSON.stringify(seed.teams));
      localStorage.setItem(STORAGE_KEYS.PLAYERS, JSON.stringify(seed.players));
      localStorage.setItem(STORAGE_KEYS.SESSIONS, JSON.stringify(seed.sessions));
      localStorage.setItem(STORAGE_KEYS.ATTENDANCE, JSON.stringify(seed.attendance));
      localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(seed.matches));
      localStorage.setItem(STORAGE_KEYS.EVENTS, JSON.stringify([]));
      localStorage.setItem(STORAGE_KEYS.NOTES, JSON.stringify([]));
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(SEED_USERS));
      localStorage.setItem(
        STORAGE_KEYS.ACTIVITY_LOGS,
        JSON.stringify([
          {
            id: 'log-seed-1',
            userId: 'user-coach-1',
            userName: 'Entrenador Principal',
            action: 'INICIO_SISTEMA',
            details: 'Inicialización de la base de datos de Cronomister Mareo',
            timestamp: new Date().toISOString(),
          },
        ])
      );
      // No iniciar sesión automáticamente por defecto en nuevos dispositivos para proteger el acceso de Admin
      localStorage.setItem(STORAGE_KEYS.CURRENT_TEAM_ID, JSON.stringify(seed.teams[0].id));
    } else {
      // Actualización de Debutantes A: 20 min por parte,
      // actualizar plantilla oficial de Debutantes A (9 jugadores)
      // y vincular los jugadores dobles con Pre C (Martín Álvarez y José Díaz "Pepe").
      // Las asistencias reales pasadas por el cuerpo técnico se preservan estrictamente intactas.

      const prevUsers = getFromStorage<UserProfile[]>(STORAGE_KEYS.USERS, []);
      SEED_USERS.forEach((su) => {
        const idx = prevUsers.findIndex((u) => u.email.toLowerCase() === su.email.toLowerCase());
        if (idx === -1) {
          prevUsers.push(su);
        } else {
          prevUsers[idx] = { ...su, ...prevUsers[idx], status: 'active', password: prevUsers[idx].password || su.password };
        }
      });
      localStorage.setItem(STORAGE_KEYS.USERS, JSON.stringify(prevUsers));

      // Sincronizar plantillas: actualizar Debutantes A a la lista real oficial
      const prevMatches = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
      const prevPlayers = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
      const prevTeams = getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);

      // Conservar registros ya editados por el usuario
      const mergedMatches = [...seed.matches];
      prevMatches.forEach((pm) => {
        const seedIndex = mergedMatches.findIndex((m) => m.id === pm.id);
        if (seedIndex !== -1) {
          const isPrecOldSeed = pm.id.startsWith('m-prec-') && Number(pm.id.replace('m-prec-', '')) <= 9;
          if (!isPrecOldSeed) {
            mergedMatches[seedIndex] = {
              ...mergedMatches[seedIndex],
              ...pm,
              records: pm.records && Object.keys(pm.records).length > 0 ? pm.records : mergedMatches[seedIndex].records,
            };
          }
        } else if (!pm.id.startsWith('m-prec-') && !pm.id.startsWith('m-deba-')) {
          mergedMatches.push(pm);
        }
      });

      // Conservar jugadores existentes de otros equipos (ej. Pre C) y actualizar linkedPlayerId
      const nonDebuAPlayers = prevPlayers
        .filter((p) => p.teamId !== 'team-deba')
        .map((p) => {
          if (p.id === 'p-3') return { ...p, linkedPlayerId: 'p-da-jose-diaz' };
          if (p.id === 'p-4') return { ...p, linkedPlayerId: 'p-da-martin-alvarez' };
          return p;
        });

      // Tomar los 9 jugadores oficiales de Debutantes A desde seed
      const debuAPlayers = seed.players.filter((p) => p.teamId === 'team-deba');
      const mergedPlayers = [...nonDebuAPlayers, ...debuAPlayers];

      const mergedTeams = seed.teams.map((st) => {
        const existing = prevTeams.find((pt) => pt.id === st.id);
        if (!existing) return st;
        // Para team-deba: actualizar también la duración a 20 min/parte
        const updatedSettings =
          st.id === 'team-deba'
            ? { ...existing.settings, isConfigured: true, halfDurationMinutes: 20 }
            : { ...existing.settings, isConfigured: true };
        return { ...existing, settings: updatedSettings };
      });

      // Ampliar calendario de sesiones de entrenamiento hasta fin de temporada (junio 2027)
      const prevSessions = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []);
      const existingSessionIds = new Set(prevSessions.map((s) => s.id));
      const newSessions = seed.sessions.filter((s) => !existingSessionIds.has(s.id));
      const mergedSessions = newSessions.length > 0
        ? [...prevSessions, ...newSessions].sort((a, b) => a.date.localeCompare(b.date))
        : prevSessions;

      localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(mergedMatches));
      localStorage.setItem(STORAGE_KEYS.PLAYERS, JSON.stringify(mergedPlayers));
      localStorage.setItem(STORAGE_KEYS.TEAMS, JSON.stringify(mergedTeams));
      localStorage.setItem(STORAGE_KEYS.SESSIONS, JSON.stringify(mergedSessions));

      // Sincronizar cambios con Supabase
      scheduleCloudSync(STORAGE_KEYS.TEAMS);
      scheduleCloudSync(STORAGE_KEYS.PLAYERS);
      scheduleCloudSync(STORAGE_KEYS.MATCHES);
      if (newSessions.length > 0) {
        scheduleCloudSync(STORAGE_KEYS.SESSIONS);
      }
    }

    localStorage.setItem('cronomister_store_version', STORE_VERSION);
    notify();
  }

  // Asegurar que el partido de J7 vs Codema "C" figure con el resultado oficial 3-2 y minutaje oficial
  try {
    const rawMatches = localStorage.getItem(STORAGE_KEYS.MATCHES);
    if (rawMatches) {
      const currentMatches: Match[] = JSON.parse(rawMatches);
      const seedCodema = getInitialSeedData().matches.find((m) => m.id === 'm-prec-7');
      let matchFixed = false;
      const fixed = currentMatches.map((m) => {
        if (
          (m.id === 'm-prec-7' || (m.round === 7 && m.rival.toLowerCase().includes('codema'))) &&
          (m.status !== 'finished' || m.scoreMareo !== 3 || m.scoreRival !== 2 || !m.records || Object.keys(m.records).length === 0)
        ) {
          matchFixed = true;
          return {
            ...m,
            status: 'finished' as const,
            scoreMareo: 3,
            scoreRival: 2,
            generalNote: 'Victoria 3-2.',
            records: seedCodema?.records || m.records,
          };
        }
        return m;
      });
      if (matchFixed) {
        localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(fixed));
        scheduleCloudSync(STORAGE_KEYS.MATCHES);
      }
    }
  } catch (err) {
    console.warn('[initStore] Error sincronizando J7 Codema:', err);
  }

  // Asegurar que el partido de J8 vs Asunción C.F. "C" figure con el resultado oficial y minutaje oficial
  try {
    const rawMatches = localStorage.getItem(STORAGE_KEYS.MATCHES);
    if (rawMatches) {
      const currentMatches: Match[] = JSON.parse(rawMatches);
      const seedAsuncion = getInitialSeedData().matches.find((m) => m.id === 'm-prec-8');
      let matchFixed = false;
      const fixed = currentMatches.map((m) => {
        if (
          (m.id === 'm-prec-8' || (m.round === 8 && m.rival.toLowerCase().includes('asunción'))) &&
          (m.status !== 'finished' || !m.records || Object.keys(m.records).length === 0)
        ) {
          matchFixed = true;
          return {
            ...m,
            status: 'finished' as const,
            generalNote: m.generalNote || 'Minutaje oficial completado.',
            records: seedAsuncion?.records || m.records,
          };
        }
        return m;
      });
      if (matchFixed) {
        localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(fixed));
        scheduleCloudSync(STORAGE_KEYS.MATCHES);
      }
    }
  } catch (err) {
    console.warn('[initStore] Error sincronizando J8 Asunción:', err);
  }

  // Asegurar que el partido de J9 vs Asunción C.F. "F" figure con el resultado oficial 3-3 y minutaje oficial
  try {
    const rawMatches = localStorage.getItem(STORAGE_KEYS.MATCHES);
    if (rawMatches) {
      const currentMatches: Match[] = JSON.parse(rawMatches);
      const seedAsuncionF = getInitialSeedData().matches.find((m) => m.id === 'm-prec-9');
      let matchFixed = false;
      const fixed = currentMatches.map((m) => {
        if (
          (m.id === 'm-prec-9' || (m.round === 9 && m.rival.toLowerCase().includes('asunción') && m.rival.toLowerCase().includes('"f"'))) &&
          seedAsuncionF &&
          (m.status !== 'finished' || m.scoreMareo !== 3 || m.scoreRival !== 3 || !m.records || Object.values(m.records).every((r) => !r.minutes))
        ) {
          matchFixed = true;
          const hasMinutes = Boolean(m.records && Object.values(m.records).some((r) => r.minutes > 0));
          return {
            ...m,
            status: 'finished' as const,
            scoreMareo: 3,
            scoreRival: 3,
            generalNote: m.generalNote && m.generalNote !== 'Minutaje oficial completado.' ? m.generalNote : 'Empate 3-3.',
            records: hasMinutes ? m.records : seedAsuncionF.records,
          };
        }
        return m;
      });
      if (matchFixed) {
        localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(fixed));
        scheduleCloudSync(STORAGE_KEYS.MATCHES);
      }
    }
  } catch (err) {
    console.warn('[initStore] Error sincronizando J9 Asunción F:', err);
  }

  // Eliminar partido de prueba y torneos de ejemplo iniciales (el usuario puede crear/editar/borrar libremente los suyos)
  try {
    const deprecatedSeedIds = new Set(['m-prec-prueba', 'm-prec-torneo-1', 'm-deba-torneo-1']);
    const rawMatches = localStorage.getItem(STORAGE_KEYS.MATCHES);
    if (rawMatches) {
      const currentMatches: Match[] = JSON.parse(rawMatches);
      const filtered = currentMatches.filter((m) => !deprecatedSeedIds.has(m.id));
      if (filtered.length !== currentMatches.length) {
        localStorage.setItem(STORAGE_KEYS.MATCHES, JSON.stringify(filtered));
        scheduleCloudSync(STORAGE_KEYS.MATCHES);
      }
    }
    const rawEvents = localStorage.getItem(STORAGE_KEYS.EVENTS);
    if (rawEvents) {
      const currentEvents: MatchEvent[] = JSON.parse(rawEvents);
      const filteredEvents = currentEvents.filter((e) => !deprecatedSeedIds.has(e.matchId));
      if (filteredEvents.length !== currentEvents.length) {
        localStorage.setItem(STORAGE_KEYS.EVENTS, JSON.stringify(filteredEvents));
        scheduleCloudSync(STORAGE_KEYS.EVENTS);
      }
    }
  } catch (err) {
    console.warn('[initStore] Error limpiando partidos de prueba y torneos seed:', err);
  }

  // Escuchar cambios de otras pestañas
  window.addEventListener('storage', () => {
    notify();
  });
}

// --- REGISTRO DE ACTIVIDAD (AUDITORÍA INMUTABLE) ---

export function getActivityLogs(filters?: {
  userId?: string;
  teamId?: string;
  date?: string;
}): ActivityLogEntry[] {
  const all = getFromStorage<ActivityLogEntry[]>(STORAGE_KEYS.ACTIVITY_LOGS, []);
  return all
    .filter((log) => {
      if (filters?.userId && log.userId !== filters.userId) return false;
      if (filters?.teamId && log.teamId && log.teamId !== filters.teamId) return false;
      if (filters?.date && !log.timestamp.startsWith(filters.date)) return false;
      return true;
    })
    .sort((a, b) => (a.timestamp > b.timestamp ? -1 : 1));
}

export function logActivity(
  action: string,
  details: string,
  previousValue?: string,
  newValue?: string,
  teamId?: string
): ActivityLogEntry {
  const user = getCurrentUser();
  const all = getFromStorage<ActivityLogEntry[]>(STORAGE_KEYS.ACTIVITY_LOGS, []);

  const newLog: ActivityLogEntry = {
    id: `log-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    userId: user.id,
    userName: user.name,
    action,
    details,
    previousValue,
    newValue,
    teamId,
    timestamp: new Date().toISOString(),
  };

  all.unshift(newLog);
  if (all.length > 1000) all.pop();
  setToStorage(STORAGE_KEYS.ACTIVITY_LOGS, all);
  return newLog;
}

// --- GESTIÓN DE USUARIOS Y ROLES ---

export function getUsers(): UserProfile[] {
  return getFromStorage<UserProfile[]>(STORAGE_KEYS.USERS, SEED_USERS);
}

export function getCurrentUser(): UserProfile {
  const users = getUsers();
  const currentId = getFromStorage<string>(STORAGE_KEYS.CURRENT_USER_ID, users[0]?.id || 'user-coach-1');
  return users.find((u) => u.id === currentId) || users[0];
}

export function setCurrentUser(userId: string) {
  setToStorage(STORAGE_KEYS.CURRENT_USER_ID, userId);
  // Ajustar equipo actual si el usuario no tiene acceso al actual
  const user = getUsers().find((u) => u.id === userId);
  const currentTeamId = getCurrentTeamId();
  if (user && !user.teamIds.includes(currentTeamId)) {
    setCurrentTeamId(user.teamIds[0] || '');
  }
}

export function saveCloudUserToStorage(user: UserProfile): void {
  const users = getUsers();
  const idx = users.findIndex((u) => u.email.toLowerCase() === user.email.toLowerCase());
  if (idx === -1) {
    users.push(user);
  } else {
    users[idx] = { ...users[idx], ...user };
  }
  setToStorage(STORAGE_KEYS.USERS, users);
}

export function syncUsersFromCloud(cloudUsers: UserProfile[]): void {
  const users = getUsers();
  cloudUsers.forEach((cu) => {
    const idx = users.findIndex((u) => u.email.toLowerCase() === cu.email.toLowerCase());
    if (idx === -1) {
      users.push(cu);
    } else {
      users[idx] = { ...users[idx], ...cu };
    }
  });
  setToStorage(STORAGE_KEYS.USERS, users);
}

export async function fetchAndSyncUsersFromCloud(): Promise<UserProfile[]> {
  if (typeof window === 'undefined') return [];
  try {
    const res = await fetch('/api/admin/users', {
      headers: await getCloudAuthHeaders(),
    });
    const data = await res.json();
    if (!res.ok || !data.success || !Array.isArray(data.users)) {
      throw new Error(data.error || 'No se pudieron cargar los usuarios desde Supabase');
    }
    syncUsersFromCloud(data.users);
    return data.users;
  } catch (err) {
    console.error('[CloudSync] Error cargando usuarios de Supabase:', err);
    throw err;
  }
}

export async function syncCurrentUserPermissions(): Promise<void> {
  if (typeof window === 'undefined' || !supabase) return;
  try {
    const response = await fetch('/api/account', { headers: await getCloudAuthHeaders() });
    const data = await response.json();
    if (!response.ok || !data.success || !data.user) {
      throw new Error(data.error || 'No se pudieron actualizar los permisos de la cuenta');
    }
    saveCloudUserToStorage(data.user);
    setCurrentUser(data.user.id);
  } catch (err) {
    console.error('[CloudSync] Error actualizando permisos de la cuenta:', err);
    throw err;
  }
}

export async function syncSharedDataFromCloud(teamId?: string): Promise<void> {
  if (typeof window === 'undefined' || !supabase) return;
  if (cloudPullInProgress) return;
  if (cloudSyncTimer || pendingCloudKeys.size > 0 || inFlightCloudSync) {
    await flushCloudSync().catch(() => {});
  }
  // Si todavía hay cambios pendientes sin poder subirse, no sobrescribir los datos locales con una lectura antigua
  if (pendingCloudKeys.size > 0 || inFlightCloudSync) return;

  cloudPullInProgress = true;
  let hadChanges = false;
  const mutationVersionBeforePull = localMutationVersion;
  try {
    const query = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
    const response = await fetch(`/api/shared-data${query}`, { headers: await getCloudAuthHeaders() });
    const data = await response.json();
    if (!response.ok || !data.success || !Array.isArray(data.states)) {
      throw new Error(data.error || 'No se pudieron cargar los datos compartidos');
    }

    // Si hubo una mutación local mientras el GET estaba en curso, no pisar el estado local reciente
    if (localMutationVersion !== mutationVersionBeforePull || pendingCloudKeys.size > 0 || inFlightCloudSync) {
      return;
    }

    const localTeams = getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);
    const allowedTeamIds: string[] = data.teamIds === null
      ? localTeams.map((team) => team.id)
      : Array.isArray(data.teamIds)
        ? data.teamIds.filter((teamId: unknown): teamId is string => typeof teamId === 'string')
        : [];
    const teamIdsToInitialize: string[] = Array.isArray(data.requestedTeamIds)
      ? data.requestedTeamIds
      : allowedTeamIds;
    const states = new Map<string, TeamCloudState>();
    data.states.forEach((entry: { teamId: string; state: TeamCloudState }) => {
      if (entry && typeof entry.teamId === 'string' && entry.state && typeof entry.state === 'object') {
        states.set(entry.teamId, entry.state);
      }
    });

    applyingCloudState = true;
    try {
      states.forEach((state, tid) => {
        if (applyTeamCloudState(tid, state)) {
          hadChanges = true;
        }
      });
    } finally {
      applyingCloudState = false;
    }

    if (getCurrentUser().role === 'admin') {
      for (const tid of teamIdsToInitialize) {
        if (!states.has(tid) && localTeams.some((team) => team.id === tid)) {
          await saveTeamCloudState(tid);
        }
      }
    }
    if (cloudSyncError) {
      cloudSyncError = null;
      hadChanges = true;
    }
  } catch (error: unknown) {
    cloudSyncError = error instanceof Error ? error.message : 'Error al cargar los datos compartidos';
    hadChanges = true;
    throw error;
  } finally {
    cloudPullInProgress = false;
    if (hadChanges) notify();
  }
}

export async function syncAttendanceFromCloud(teamId = getCurrentTeamId()): Promise<AttendanceRecord[]> {
  await syncSharedDataFromCloud(teamId);
  return getFromStorage<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []);
}

export function inviteUser(
  email: string,
  name: string,
  role: UserRole = 'delegate',
  teamIds: string[] = [],
  initialPermissions?: UserPermissions
): UserProfile {
  const admin = getCurrentUser();
  if (admin.role !== 'admin') {
    throw new Error('Solo el administrador puede invitar usuarios');
  }

  const users = getUsers();
  const existing = users.find((u) => u.email.toLowerCase() === email.toLowerCase());

  if (existing) {
    throw new Error('Ya existe un usuario con este correo electrónico');
  }

  const permissionsByTeam: Record<string, UserPermissions> = {};
  teamIds.forEach((tId) => {
    permissionsByTeam[tId] = initialPermissions || { ...DEFAULT_DELEGATE_PERMISSIONS };
  });

  const newUser: UserProfile = {
    id: `user-inv-${Date.now()}`,
    email,
    name,
    role,
    status: 'invited',
    teamIds,
    permissionsByTeam,
    invitedAt: new Date().toISOString(),
    password: 'mareo' + Math.floor(1000 + Math.random() * 9000),
  };

  users.push(newUser);
  setToStorage(STORAGE_KEYS.USERS, users);

  logActivity(
    'INVITACION_USUARIO',
    `Invitado ${name} (${email}) con rol ${role} para ${teamIds.length} equipos`,
    undefined,
    JSON.stringify({ email, role, teamIds })
  );

  return newUser;
}

export function toggleUserStatus(userId: string): boolean {
  const admin = getCurrentUser();
  if (admin.role !== 'admin') {
    throw new Error('Solo el administrador puede activar o desactivar usuarios');
  }

  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user || user.role === 'admin') return false; // El admin no puede desactivarse a sí mismo

  const prevStatus = user.status || 'active';
  const newStatus = prevStatus === 'active' ? 'disabled' : 'active';
  user.status = newStatus;

  setToStorage(STORAGE_KEYS.USERS, users);

  logActivity(
    'ESTADO_USUARIO_MODIFICADO',
    `Usuario ${user.name} cambiado a estado ${newStatus}`,
    prevStatus,
    newStatus
  );

  return true;
}

export function updateUserPermissions(
  userId: string,
  teamId: string,
  permissions: Partial<UserPermissions>
): boolean {
  const admin = getCurrentUser();
  if (admin.role !== 'admin') {
    throw new Error('Solo el administrador puede modificar permisos');
  }

  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return false;

  if (!user.permissionsByTeam) {
    user.permissionsByTeam = {};
  }
  const currentTeamPerms = user.permissionsByTeam[teamId] || { ...DEFAULT_DELEGATE_PERMISSIONS };
  const updatedPerms = { ...currentTeamPerms, ...permissions };

  user.permissionsByTeam[teamId] = updatedPerms;
  setToStorage(STORAGE_KEYS.USERS, users);

  logActivity(
    'PERMISOS_MODIFICADOS',
    `Permisos de ${user.name} actualizados para equipo ${teamId}`,
    JSON.stringify(currentTeamPerms),
    JSON.stringify(updatedPerms),
    teamId
  );

  return true;
}

export function updateUserTeams(userId: string, teamIds: string[]): boolean {
  const admin = getCurrentUser();
  if (admin.role !== 'admin') {
    throw new Error('Solo el administrador puede asignar equipos');
  }

  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return false;

  const prevTeams = [...user.teamIds];
  user.teamIds = teamIds;

  // Inicializar permisos para nuevos equipos si faltaban
  if (!user.permissionsByTeam) user.permissionsByTeam = {};
  teamIds.forEach((tId) => {
    if (!user.permissionsByTeam![tId]) {
      user.permissionsByTeam![tId] = { ...DEFAULT_DELEGATE_PERMISSIONS };
    }
  });

  setToStorage(STORAGE_KEYS.USERS, users);

  logActivity(
    'EQUIPOS_USUARIO_MODIFICADOS',
    `Equipos asignados a ${user.name} actualizados`,
    prevTeams.join(','),
    teamIds.join(',')
  );

  return true;
}

export function resetUserPassword(userId: string, newPassword?: string): string {
  const admin = getCurrentUser();
  if (admin.role !== 'admin') {
    throw new Error('Solo el administrador puede restablecer accesos');
  }

  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) throw new Error('Usuario no encontrado');

  const generated = newPassword || 'mareo' + Math.floor(1000 + Math.random() * 9000);
  user.password = generated;
  setToStorage(STORAGE_KEYS.USERS, users);

  logActivity(
    'RESTABLECIMIENTO_ACCESO',
    `Acceso restablecido para ${user.name} (${user.email})`
  );

  return generated;
}

export function loginUser(
  email: string,
  password?: string
): { success: boolean; error?: string; user?: UserProfile } {
  const users = getUsers();
  const user = users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());

  if (!user) {
    return { success: false, error: 'No existe ninguna cuenta con este correo. Acceso solo por invitación.' };
  }

  if (user.status === 'disabled') {
    return { success: false, error: 'Esta cuenta ha sido desactivada por el administrador de Mareo.' };
  }

  if (user.password && password && user.password !== password) {
    return { success: false, error: 'Contraseña incorrecta.' };
  }

  setCurrentUser(user.id);
  logActivity('INICIO_SESION', `Usuario ${user.name} (${user.email}) ha iniciado sesión`);
  return { success: true, user };
}

export function logoutUser(): void {
  const user = getCurrentUser();
  logActivity('CIERRE_SESION', `Usuario ${user.name} ha cerrado sesión`);
  if (typeof window !== 'undefined') {
    localStorage.removeItem(STORAGE_KEYS.CURRENT_USER_ID);
    notify();
  }
  if (supabase) {
    supabase.auth.signOut().catch((error: unknown) => {
      console.error('[auth] Error cerrando sesión en Supabase:', error);
    });
  }
}

export function isAuthenticated(): boolean {
  if (typeof window === 'undefined') return false;
  const raw = localStorage.getItem(STORAGE_KEYS.CURRENT_USER_ID);
  return !!raw;
}

export function inviteDelegate(teamId: string, email: string, name: string): UserProfile {
  return inviteUser(email, name, 'delegate', [teamId]);
}

// --- GESTIÓN DE EQUIPOS ---

export function getTeams(): Team[] {
  return getFromStorage<Team[]>(STORAGE_KEYS.TEAMS, []);
}

export function getAvailableTeamsForCurrentUser(): Team[] {
  const user = getCurrentUser();
  const allTeams = getTeams();
  return allTeams.filter((t) => user.teamIds.includes(t.id));
}

export function getCurrentTeamId(): string {
  const teams = getAvailableTeamsForCurrentUser();
  const fallback = teams[0]?.id || '';
  return getFromStorage<string>(STORAGE_KEYS.CURRENT_TEAM_ID, fallback);
}

export function setCurrentTeamId(teamId: string) {
  setToStorage(STORAGE_KEYS.CURRENT_TEAM_ID, teamId);
}

export function getCurrentTeam(): Team | null {
  const teamId = getCurrentTeamId();
  return getTeams().find((t) => t.id === teamId) || null;
}

export function updateTeamSettings(
  teamId: string,
  settings: Partial<Team['settings']>
): boolean {
  const user = getCurrentUser();
  if (user.role !== 'admin') {
    throw new Error('Solo el administrador puede modificar la configuración del equipo');
  }

  const teams = getTeams();
  const team = teams.find((t) => t.id === teamId);
  if (!team) return false;

  team.settings = {
    ...team.settings,
    ...settings,
    isConfigured: true,
  };

  setToStorage(STORAGE_KEYS.TEAMS, teams);
  return true;
}

// --- GESTIÓN DE JUGADORES (CRUD + CSV) ---

export function getPlayers(teamId?: string): Player[] {
  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  const targetTeam = teamId || getCurrentTeamId();
  return all.filter((p) => p.teamId === targetTeam);
}

export function getPlayerById(playerId: string): Player | null {
  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  return all.find((p) => p.id === playerId) || null;
}

export function addPlayer(
  player: Omit<Player, 'id' | 'teamId' | 'createdAt'>,
  teamId?: string
): Player {
  const user = getCurrentUser();
  if (user.role !== 'admin') {
    throw new Error('Solo el administrador puede dar de alta jugadores');
  }

  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);

  const newPlayer: Player = {
    ...player,
    id: `p-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    teamId: targetTeam,
    createdAt: new Date().toISOString(),
  };

  all.push(newPlayer);
  setToStorage(STORAGE_KEYS.PLAYERS, all);

  logActivity(
    'ALTA_JUGADOR',
    `Jugador añadido: ${newPlayer.fullName} (Dorsal ${newPlayer.dorsal ?? '—'})`,
    undefined,
    JSON.stringify({ id: newPlayer.id, name: newPlayer.fullName, dorsal: newPlayer.dorsal }),
    targetTeam
  );

  return newPlayer;
}

export function updatePlayer(playerId: string, updates: Partial<Player>): boolean {
  const user = getCurrentUser();
  if (user.role !== 'admin') {
    throw new Error('Solo el administrador puede modificar datos de jugadores');
  }

  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  const idx = all.findIndex((p) => p.id === playerId);
  if (idx === -1) return false;

  const previous = { ...all[idx] };
  all[idx] = { ...all[idx], ...updates };
  setToStorage(STORAGE_KEYS.PLAYERS, all);

  logActivity(
    'MODIFICACION_JUGADOR',
    `Datos actualizados de ${all[idx].fullName}`,
    JSON.stringify(previous),
    JSON.stringify(updates),
    all[idx].teamId
  );

  return true;
}

export function deletePlayer(playerId: string): boolean {
  const user = getCurrentUser();
  if (user.role !== 'admin') {
    throw new Error('Solo el entrenador principal (admin) puede eliminar jugadores (RGPD)');
  }

  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  const playerToDelete = all.find((p) => p.id === playerId);
  const filtered = all.filter((p) => p.id !== playerId);
  if (filtered.length === all.length) return false;

  setToStorage(STORAGE_KEYS.PLAYERS, filtered);

  if (playerToDelete) {
    logActivity(
      'BAJA_JUGADOR',
      `Jugador eliminado: ${playerToDelete.fullName} (Dorsal ${playerToDelete.dorsal ?? '—'})`,
      JSON.stringify(playerToDelete),
      undefined,
      playerToDelete.teamId
    );
  }

  return true;
}

export function importPlayers(
  parsedPlayers: Array<{ dorsal: number | null; firstName: string; fullName: string; position?: string }>,
  teamId?: string
): number {
  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  let count = 0;

  for (const item of parsedPlayers) {
    const newPlayer: Player = {
      id: `p-${Date.now()}-${count}-${Math.floor(Math.random() * 1000)}`,
      teamId: targetTeam,
      dorsal: item.dorsal,
      firstName: item.firstName,
      fullName: item.fullName,
      position: item.position,
      isActive: true,
      createdAt: new Date().toISOString(),
    };
    all.push(newPlayer);
    count++;
  }

  setToStorage(STORAGE_KEYS.PLAYERS, all);
  return count;
}

// --- ENTRENAMIENTOS Y ASISTENCIA ---

export function getSessions(teamId?: string): TrainingSession[] {
  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []);
  return all
    .filter((s) => s.teamId === targetTeam)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function getOrCreateSession(date: string, teamId?: string): TrainingSession {
  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []);
  const existing = all.find((s) => s.teamId === targetTeam && s.date === date);

  if (existing) return existing;

  const newSession: TrainingSession = {
    id: date,
    teamId: targetTeam,
    date,
    generalNote: '',
    createdAt: new Date().toISOString(),
  };

  all.push(newSession);
  setToStorage(STORAGE_KEYS.SESSIONS, all);
  return newSession;
}

export function updateSessionNote(date: string, note: string, teamId?: string) {
  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []);
  const session = all.find((s) => s.teamId === targetTeam && s.date === date);
  if (session) {
    session.generalNote = note;
    setToStorage(STORAGE_KEYS.SESSIONS, all);
  }
}

export function getAttendance(teamId?: string): AttendanceRecord[] {
  const all = getFromStorage<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []);
  if (!teamId) return all;
  const sessions = getSessions(teamId);
  const playerIds = new Set(
    getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, [])
      .filter((player) => player.teamId === teamId)
      .map((player) => player.id)
  );
  return filterAttendanceForTeam(all, sessions, playerIds);
}

export function setAttendanceRecord(
  sessionId: string,
  playerId: string,
  status: 'S' | 'A' | 'N' | null,
  note?: string,
  reason?: import('@/types').AttendanceReason
) {
  const user = getCurrentUser();
  const currentTeamId = getCurrentTeamId();
  assertPermission(user, currentTeamId, 'pass_attendance', 'pasar lista');

  const todayStr = new Date().toISOString().slice(0, 10);
  if (sessionId < todayStr) {
    assertPermission(user, currentTeamId, 'edit_past_data', 'modificar asistencias de fechas pasadas');
  }

  const all = getFromStorage<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []);
  const idx = all.findIndex((a) => a.sessionId === sessionId && a.playerId === playerId);
  const prevStatus = idx !== -1 ? all[idx].status : undefined;

  if (status === null && idx === -1) return;

  if (idx !== -1 && status === null) {
    all[idx].deletedAt = new Date().toISOString();
    all[idx].note = '';
    all[idx].reason = null;
    all[idx].updatedAt = all[idx].deletedAt;
  } else if (idx !== -1 && status !== null) {
    all[idx].status = status;
    delete all[idx].deletedAt;
    if (note !== undefined) all[idx].note = note;
    // Limpiar motivo si asistió; actualizar si se proporcionó uno
    if (status === 'S') {
      all[idx].reason = null;
    } else if (reason !== undefined) {
      all[idx].reason = reason;
    }
    all[idx].updatedAt = new Date().toISOString();
  } else if (status !== null) {
    all.push({
      id: `att-${sessionId}-${playerId}`,
      sessionId,
      playerId,
      status,
      reason: status === 'S' ? null : (reason ?? null),
      note: note || '',
      updatedAt: new Date().toISOString(),
    });
  }

  // Sincronización automática para jugadores con doble equipo (ej. Pre C y Debutantes A)
  // Garantiza que la asistencia se refleje en ambos equipos y que las faltas no cuenten por dos
  const linkedId = getLinkedPlayerId(playerId);
  if (linkedId) {
    const sessionDate = sessionId.match(/\d{4}-\d{2}-\d{2}$/)?.[0] || sessionId;
    const allSessions = getFromStorage<TrainingSession[]>(STORAGE_KEYS.SESSIONS, []);
    const linkedPlayer = getPlayerById(linkedId);
    if (linkedPlayer) {
      const otherSession = allSessions.find(
        (s) => s.teamId === linkedPlayer.teamId && (s.date === sessionDate || s.id === sessionDate || s.id.endsWith(sessionDate))
      );
      const otherSessionId = otherSession ? otherSession.id : sessionDate;

      const otherIdx = all.findIndex(
        (a) => (a.sessionId === otherSessionId || a.sessionId.endsWith(sessionDate)) && a.playerId === linkedId
      );

      if (status === null && otherIdx !== -1) {
        all[otherIdx].deletedAt = new Date().toISOString();
        all[otherIdx].note = '';
        all[otherIdx].reason = null;
        all[otherIdx].updatedAt = all[otherIdx].deletedAt;
      } else if (otherIdx !== -1 && status !== null) {
        all[otherIdx].status = status;
        delete all[otherIdx].deletedAt;
        if (note !== undefined) all[otherIdx].note = note;
        all[otherIdx].reason = status === 'S' ? null : (reason !== undefined ? reason : all[otherIdx].reason);
        all[otherIdx].updatedAt = new Date().toISOString();
      } else if (status !== null) {
        all.push({
          id: `att-${otherSessionId}-${linkedId}`,
          sessionId: otherSessionId,
          playerId: linkedId,
          status,
          reason: status === 'S' ? null : (reason ?? null),
          note: note || '',
          updatedAt: new Date().toISOString(),
        });
      }
    }
  }

  setToStorage(STORAGE_KEYS.ATTENDANCE, all);

  logActivity(
    status === null ? 'BORRADO_ASISTENCIA' : 'REGISTRO_ASISTENCIA',
    status === null
      ? `Asistencia desmarcada en sesión ${sessionId}`
      : `Asistencia actualizada en sesión ${sessionId} (${status}${reason ? ' - ' + reason : ''})`,
    prevStatus,
    status ?? '',
    currentTeamId
  );
}

// --- PARTIDOS Y CRONÓMETRO ---

export function getMatches(teamId?: string): Match[] {
  const targetTeam = teamId || getCurrentTeamId();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  return all
    .filter((m) => m.teamId === targetTeam)
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

export function getMatchById(matchId: string): Match | null {
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  return all.find((m) => m.id === matchId) || null;
}

/** Devuelve la duración de una parte en minutos, usando el override del partido si existe */
export function getMatchHalfDuration(match: Match, team: Team): number {
  return match.halfDurationMinutes ?? team.settings.halfDurationMinutes;
}

/** Devuelve la duración total del partido en minutos */
export function getMatchTotalDuration(match: Match, team: Team): number {
  return getMatchHalfDuration(match, team) * 2;
}

export function addMatch(
  match: Omit<Match, 'id' | 'teamId' | 'status' | 'records' | 'createdAt'>,
  teamId?: string
): Match {
  const user = getCurrentUser();
  const targetTeam = teamId || getCurrentTeamId();
  if (user.role !== 'admin') {
    assertPermission(user, targetTeam, 'control_match', 'programar nuevos partidos');
  }
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);

  const newMatch: Match = {
    ...match,
    id: `m-${Date.now()}`,
    teamId: targetTeam,
    status: 'scheduled',
    records: {},
    createdAt: new Date().toISOString(),
  };

  all.push(newMatch);
  setToStorage(STORAGE_KEYS.MATCHES, all);

  logActivity(
    'CREACION_PARTIDO',
    `Partido programado: J${newMatch.round} vs ${newMatch.rival} (${newMatch.date})`,
    undefined,
    JSON.stringify({ round: newMatch.round, rival: newMatch.rival, date: newMatch.date }),
    targetTeam
  );

  return newMatch;
}

export function updateMatch(
  matchId: string,
  updates: Partial<Omit<Match, 'scoreMareo' | 'scoreRival'>> & {
    scoreMareo?: number | null;
    scoreRival?: number | null;
  }
): boolean {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const idx = all.findIndex((m) => m.id === matchId);
  if (idx === -1) return false;

  const currentMatch = all[idx];
  const modifiesActa =
    updates.scoreMareo !== undefined ||
    updates.scoreRival !== undefined ||
    updates.records !== undefined ||
    (updates.status !== undefined && updates.status !== currentMatch.status);

  if (currentMatch.status === 'finished' && modifiesActa) {
    assertPermission(user, currentMatch.teamId, 'edit_past_data', 'modificar el acta de un partido finalizado');
  } else if (updates.records !== undefined || updates.status !== undefined) {
    const canControl = hasPermission(user, currentMatch.teamId, 'control_match');
    const canConvocatoria = hasPermission(user, currentMatch.teamId, 'edit_convocatoria');
    if (!canControl && !canConvocatoria) {
      assertPermission(user, currentMatch.teamId, 'control_match', 'modificar datos del partido');
    }
  }

  const previousState = {
    scoreMareo: currentMatch.scoreMareo,
    scoreRival: currentMatch.scoreRival,
    status: currentMatch.status,
  };

  const { scoreMareo: newScoreMareo, scoreRival: newScoreRival, ...otherUpdates } = updates;
  const updated: Match = { ...all[idx], ...otherUpdates };

  // Limpiar marcadores si se indica explícitamente null/undefined
  if ('scoreMareo' in updates) {
    if (newScoreMareo !== null && newScoreMareo !== undefined) {
      updated.scoreMareo = newScoreMareo;
    } else {
      delete updated.scoreMareo;
    }
  }
  if ('scoreRival' in updates) {
    if (newScoreRival !== null && newScoreRival !== undefined) {
      updated.scoreRival = newScoreRival;
    } else {
      delete updated.scoreRival;
    }
  }

  all[idx] = updated;
  setToStorage(STORAGE_KEYS.MATCHES, all);

  logActivity(
    'ACTUALIZACION_PARTIDO',
    `Partido J${currentMatch.round} vs ${currentMatch.rival} actualizado (${updates.status || currentMatch.status})`,
    JSON.stringify(previousState),
    JSON.stringify(updates),
    currentMatch.teamId
  );

  return true;
}

export function deleteMatch(matchId: string): boolean {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const matchToDelete = all.find((m) => m.id === matchId);
  if (!matchToDelete) return false;

  assertPermission(user, matchToDelete.teamId, 'control_match', 'eliminar un partido');

  const filtered = all.filter((m) => m.id !== matchId);
  setToStorage(STORAGE_KEYS.MATCHES, filtered);

  const events = getFromStorage<MatchEvent[]>(STORAGE_KEYS.EVENTS, []);
  const filteredEvents = events.filter((e) => e.matchId !== matchId);
  if (filteredEvents.length !== events.length) {
    setToStorage(STORAGE_KEYS.EVENTS, filteredEvents);
  }

  logActivity(
    'BAJA_PARTIDO',
    `Partido eliminado: J${matchToDelete.round} vs ${matchToDelete.rival}`,
    JSON.stringify(matchToDelete),
    undefined,
    matchToDelete.teamId
  );

  return true;
}

export function saveMatchManualActa(
  matchId: string,
  payload: {
    status: MatchStatus;
    scoreMareo: number | null;
    scoreRival: number | null;
    records: Record<string, { status: 'J' | 'X'; isStarter: boolean; minutes: number }>;
  }
): Match | null {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const idx = all.findIndex((m) => m.id === matchId);
  if (idx === -1) return null;

  const currentMatch = all[idx];
  const canControl = hasPermission(user, currentMatch.teamId, 'control_match');
  const canConvocatoria = hasPermission(user, currentMatch.teamId, 'edit_convocatoria');
  if (!canControl && !canConvocatoria) {
    assertPermission(user, currentMatch.teamId, 'edit_convocatoria', 'editar acta y minutos manuales');
  }
  if (currentMatch.status === 'finished') {
    assertPermission(user, currentMatch.teamId, 'edit_past_data', 'modificar actas de partidos finalizados');
  }

  const normalizedRecords: Record<string, MatchPlayerRecord> = { ...(currentMatch.records || {}) };
  let hasAnyMinutes = false;
  Object.entries(payload.records).forEach(([playerId, rec]) => {
    const minutes = rec.status === 'J' ? Math.max(0, Math.round(rec.minutes || 0)) : 0;
    if (rec.status === 'J' && minutes > 0) hasAnyMinutes = true;
    normalizedRecords[playerId] = {
      playerId,
      status: rec.status,
      isStarter: rec.status === 'J' ? Boolean(rec.isStarter) : false,
      minutes,
      source: 'manual',
    };
  });

  const hasScore = payload.scoreMareo !== null && payload.scoreRival !== null;
  const effectiveStatus: MatchStatus =
    hasAnyMinutes || hasScore ? 'finished' : payload.status;

  const previousState = {
    status: currentMatch.status,
    scoreMareo: currentMatch.scoreMareo,
    scoreRival: currentMatch.scoreRival,
    records: currentMatch.records,
  };

  const updated: Match = {
    ...currentMatch,
    status: effectiveStatus,
    records: normalizedRecords,
  };
  if (effectiveStatus === 'finished' && hasScore) {
    updated.scoreMareo = payload.scoreMareo ?? 0;
    updated.scoreRival = payload.scoreRival ?? 0;
  } else {
    delete updated.scoreMareo;
    delete updated.scoreRival;
  }

  all[idx] = updated;
  setToStorage(STORAGE_KEYS.MATCHES, all);

  logActivity(
    'ACTUALIZACION_ACTA_MANUAL',
    `Acta manual guardada para J${currentMatch.round} vs ${currentMatch.rival} (${effectiveStatus})`,
    JSON.stringify(previousState),
    JSON.stringify({
      status: updated.status,
      scoreMareo: updated.scoreMareo,
      scoreRival: updated.scoreRival,
      recordsCount: Object.keys(updated.records).length,
    }),
    currentMatch.teamId
  );

  return updated;
}

export function clearMatchEvents(matchId: string): void {
  const user = getCurrentUser();
  const match = getMatchById(matchId);
  const teamId = match ? match.teamId : getCurrentTeamId();
  assertPermission(user, teamId, 'control_match', 'reiniciar eventos del partido');
  const all = getFromStorage<MatchEvent[]>(STORAGE_KEYS.EVENTS, []);
  const filtered = all.filter((e) => e.matchId !== matchId);
  if (filtered.length !== all.length) {
    setToStorage(STORAGE_KEYS.EVENTS, filtered);
  }
}

export function resetMatchToScheduled(matchId: string): boolean {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const idx = all.findIndex((m) => m.id === matchId);
  if (idx === -1) return false;
  const target = all[idx];
  assertPermission(user, target.teamId, 'control_match', 'reiniciar partido');
  if (target.status === 'finished') {
    assertPermission(user, target.teamId, 'edit_past_data', 'reiniciar partido finalizado');
  }

  const resetMatch: Match = {
    ...target,
    status: 'scheduled',
    records: {},
    lockedByUserId: null,
    lockedByUserName: null,
    lockedAt: null,
  };
  delete resetMatch.scoreMareo;
  delete resetMatch.scoreRival;

  all[idx] = resetMatch;
  setToStorage(STORAGE_KEYS.MATCHES, all);
  clearMatchEvents(matchId);

  logActivity(
    'REINICIO_PARTIDO',
    `Partido reiniciado a pendiente: J${target.round} vs ${target.rival}`,
    JSON.stringify({ status: target.status, scoreMareo: target.scoreMareo, scoreRival: target.scoreRival }),
    JSON.stringify({ status: 'scheduled' }),
    target.teamId
  );
  return true;
}

export function updateMatchRosterManual(
  matchId: string,
  playerId: string,
  updates: Partial<MatchPlayerRecord>
) {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const match = all.find((m) => m.id === matchId);
  if (!match) return;

  assertPermission(user, match.teamId, 'edit_convocatoria', 'editar convocatoria y alineaciones');
  if (match.status === 'finished') {
    assertPermission(user, match.teamId, 'edit_past_data', 'modificar actas de partidos finalizados');
  }

  const currentRecord = match.records[playerId] || {
    playerId,
    status: 'J',
    isStarter: false,
    minutes: 0,
    source: 'manual',
  };

  match.records[playerId] = {
    ...currentRecord,
    ...updates,
    source: 'manual', // Marcar explícitamente con auditoría de origen manual
  };

  setToStorage(STORAGE_KEYS.MATCHES, all);

  logActivity(
    'EDICION_MINUTOS_MANUAL',
    `Minutos manuales actualizados para jugador ${playerId} en partido J${match.round}`,
    JSON.stringify(currentRecord),
    JSON.stringify(match.records[playerId]),
    match.teamId
  );
}

// Bloqueo de partido (Match Lock)
export function acquireMatchLock(matchId: string, force = false): { success: boolean; holderName?: string } {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const match = all.find((m) => m.id === matchId);
  if (!match) return { success: false };

  const now = Date.now();
  const lockExpiresMs = 45 * 1000; // 45 segundos de heartbeat lease

  if (match.lockedByUserId && match.lockedByUserId !== user.id) {
    const lockedAtTime = match.lockedAt ? new Date(match.lockedAt).getTime() : 0;
    const isLockActive = now - lockedAtTime < lockExpiresMs;
    const canControl = user.role === 'admin' || hasPermission(user, match.teamId, 'control_match');

    // Si el bloqueo está activo y el usuario no solicita forzarlo ni tiene permisos
    if (isLockActive && !force && !canControl) {
      return { success: false, holderName: match.lockedByUserName || 'otro delegado' };
    }
  }

  // Tomar bloqueo
  match.lockedByUserId = user.id;
  match.lockedByUserName = user.name;
  match.lockedAt = new Date().toISOString();
  setToStorage(STORAGE_KEYS.MATCHES, all);

  return { success: true };
}

export function releaseMatchLock(matchId: string) {
  const user = getCurrentUser();
  const all = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  const match = all.find((m) => m.id === matchId);
  if (!match) return;

  if (match.lockedByUserId === user.id || user.role === 'admin') {
    match.lockedByUserId = null;
    match.lockedByUserName = null;
    match.lockedAt = null;
    setToStorage(STORAGE_KEYS.MATCHES, all);
  }
}

// Eventos de cronómetro
export function getMatchEvents(matchId: string): MatchEvent[] {
  const all = getFromStorage<MatchEvent[]>(STORAGE_KEYS.EVENTS, []);
  return sortMatchEvents(all.filter((e) => e.matchId === matchId));
}

export function appendMatchEvent(event: Omit<MatchEvent, 'id' | 'realTimestamp' | 'createdBy'>): MatchEvent {
  const user = getCurrentUser();
  const match = getMatchById(event.matchId);
  const teamId = match ? match.teamId : getCurrentTeamId();
  assertPermission(user, teamId, 'control_match', 'registrar eventos en el cronómetro');

  const all = getFromStorage<MatchEvent[]>(STORAGE_KEYS.EVENTS, []);

  const newEvent: MatchEvent = {
    ...event,
    id: `ev-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    realTimestamp: new Date().toISOString(),
    createdBy: user.name,
  };

  all.push(newEvent);
  setToStorage(STORAGE_KEYS.EVENTS, all);

  if (event.type === 'GOAL_MAREO' || event.type === 'GOAL_RIVAL' || event.type === 'SUBSTITUTION' || event.type === 'MATCH_END') {
    logActivity(
      'EVENTO_PARTIDO',
      `Evento ${event.type} en min ${Math.floor(event.matchSecond / 60)} (periodo ${event.period})`,
      undefined,
      JSON.stringify({ type: event.type, second: event.matchSecond }),
      teamId
    );
  }

  return newEvent;
}

// --- ANOTACIONES (HISTORIAL) ---

export function getNotes(): AppNote[] {
  return getFromStorage<AppNote[]>(STORAGE_KEYS.NOTES, []);
}

export function addAppNote(note: Omit<AppNote, 'id' | 'date' | 'authorName'>): AppNote {
  const user = getCurrentUser();
  assertPermission(user, note.teamId, 'add_notes', 'guardar notas técnicas');

  const all = getNotes();

  const newNote: AppNote = {
    ...note,
    id: `note-${Date.now()}`,
    date: new Date().toISOString().slice(0, 10),
    authorName: user.name,
  };

  all.push(newNote);
  setToStorage(STORAGE_KEYS.NOTES, all);

  logActivity(
    'NUEVA_NOTA',
    `Nota añadida para ${note.targetType} (${note.content.slice(0, 40)}...)`,
    undefined,
    note.content,
    note.teamId
  );

  return newNote;
}

// --- RGPD Y PORTABILIDAD DE DATOS ---

export function exportTeamData(teamId: string): string {
  const team = getTeams().find((t) => t.id === teamId);
  const players = getPlayers(teamId);
  const sessions = getSessions(teamId);
  const matches = getMatches(teamId);
  const attendance = getAttendance(teamId);

  const payload = {
    club: 'Escuela de Fútbol Mareo',
    exportedAt: new Date().toISOString(),
    team,
    players,
    sessions,
    attendance,
    matches,
  };

  return JSON.stringify(payload, null, 2);
}

export function deletePlayerData(playerId: string): boolean {
  const user = getCurrentUser();
  if (user.role !== 'admin') {
    throw new Error('Solo el entrenador principal puede ejercer el derecho de supresión RGPD');
  }

  // Eliminar de jugadores
  const players = getFromStorage<Player[]>(STORAGE_KEYS.PLAYERS, []);
  setToStorage(
    STORAGE_KEYS.PLAYERS,
    players.filter((p) => p.id !== playerId)
  );

  // Eliminar de asistencias
  const attendance = getFromStorage<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE, []);
  setToStorage(
    STORAGE_KEYS.ATTENDANCE,
    attendance.filter((a) => a.playerId !== playerId)
  );

  // Anonimizar en partidos históricos
  const matches = getFromStorage<Match[]>(STORAGE_KEYS.MATCHES, []);
  matches.forEach((m) => {
    if (m.records[playerId]) {
      delete m.records[playerId];
    }
  });
  setToStorage(STORAGE_KEYS.MATCHES, matches);

  return true;
}
