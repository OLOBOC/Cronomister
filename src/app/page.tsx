'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  initStore,
  subscribeToStore,
  getCurrentTeam,
  getCurrentUser,
  getUsers,
  getAvailableTeamsForCurrentUser,
  setCurrentTeamId,
  getPlayers,
  getMatches,
  getSessions,
  getAttendance,
  getNotes,
  logoutUser,
  isAuthenticated,
  syncAttendanceFromCloud,
  syncSharedDataFromCloud,
  syncCurrentUserPermissions,
  getCloudSyncError,
  retryCloudSync,
} from '@/lib/storage';
import { Team, Player, Match, TrainingSession, AttendanceRecord, AppNote, UserProfile } from '@/types';
import { Header } from '@/components/layout/Header';
import { TeamSelectorModal } from '@/components/teams/TeamSelectorModal';
import { TeamSettingsModal } from '@/components/teams/TeamSettingsModal';
import { AdminPanelModal } from '@/components/admin/AdminPanelModal';
import { LoginView } from '@/components/auth/LoginView';
import { TeamSummaryView } from '@/components/summary/TeamSummaryView';
import { TrainingView } from '@/components/training/TrainingView';
import { MatchListView } from '@/components/matches/MatchListView';
import { MatchDetailView } from '@/components/matches/MatchDetailView';
import { MatchLiveView } from '@/components/matches/MatchLiveView';
import { RosterView } from '@/components/roster/RosterView';
import { PlayerFichaView } from '@/components/player-profile/PlayerFichaView';

export default function Home() {
  const [isClient, setIsClient] = useState(false);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [cloudSyncError, setCloudSyncErrorState] = useState<string | null>(null);

  // Estados principales de navegación (por ID para mantener siempre los datos frescos del store)
  const [currentTab, setCurrentTab] = useState<'resumen' | 'entreno' | 'partidos' | 'jugadores'>('resumen');
  const [selectedPlayerId, setSelectedPlayerId] = useState<string | null>(null);
  const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null);
  const [activeLiveMatchId, setActiveLiveMatchId] = useState<string | null>(null);
  const activeLiveMatchIdRef = useRef<string | null>(null);
  activeLiveMatchIdRef.current = activeLiveMatchId;

  // Modales
  const [isTeamSelectorOpen, setIsTeamSelectorOpen] = useState(false);
  const [isTeamSettingsOpen, setIsTeamSettingsOpen] = useState(false);
  const [isAdminPanelOpen, setIsAdminPanelOpen] = useState(false);

  // Datos reactivos del Store
  const [currentUser, setCurrentUserState] = useState<UserProfile | null>(null);
  const [allUsers, setAllUsersState] = useState<UserProfile[]>([]);
  const [currentTeam, setCurrentTeamState] = useState<Team | null>(null);
  const [availableTeams, setAvailableTeamsState] = useState<Team[]>([]);
  const [players, setPlayersState] = useState<Player[]>([]);
  const [matches, setMatchesState] = useState<Match[]>([]);
  const [sessions, setSessionsState] = useState<TrainingSession[]>([]);
  const [attendance, setAttendanceState] = useState<AttendanceRecord[]>([]);
  const [notes, setNotesState] = useState<AppNote[]>([]);

  // Sincronización de datos
  const syncDataFromStore = () => {
    setCloudSyncErrorState(getCloudSyncError());
    const user = getCurrentUser();
    const team = getCurrentTeam();
    setCurrentUserState(user);
    setAllUsersState(getUsers());
    setCurrentTeamState(team);
    setAvailableTeamsState(getAvailableTeamsForCurrentUser());

    if (team) {
      setPlayersState(getPlayers(team.id));
      setMatchesState(getMatches(team.id));
      setSessionsState(getSessions(team.id));
      setAttendanceState(getAttendance(team.id));
      setNotesState(getNotes());
    }
  };

  useEffect(() => {
    setIsClient(true);
    initStore();
    const authStatus = isAuthenticated();
    setIsLoggedIn(authStatus);
    syncDataFromStore();

    const unsubscribe = subscribeToStore(() => {
      syncDataFromStore();
    });

    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!isLoggedIn) return;

    // Sincronización inmediata al estar autenticado
    syncSharedDataFromCloud()
      .then(() => syncDataFromStore())
      .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
    syncCurrentUserPermissions()
      .then(() => syncDataFromStore())
      .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));

    // Polling rápido cada 3.5 segundos mientras la ventana esté visible (no interfiere con el cronómetro en vivo)
    const dataRefreshInterval = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || activeLiveMatchIdRef.current) return;
      syncAttendanceFromCloud()
        .then(() => syncDataFromStore())
        .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
    }, 3500);

    const permissionRefreshInterval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      syncCurrentUserPermissions()
        .then(() => syncDataFromStore())
        .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
    }, 45000);

    // Sincronización instantánea al volver a la pestaña, ventana o recuperar conexión
    const handleImmediateSync = () => {
      if (document.visibilityState === 'visible') {
        syncSharedDataFromCloud()
          .then(() => syncDataFromStore())
          .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
      }
    };

    window.addEventListener('focus', handleImmediateSync);
    document.addEventListener('visibilitychange', handleImmediateSync);
    window.addEventListener('online', handleImmediateSync);

    return () => {
      window.clearInterval(dataRefreshInterval);
      window.clearInterval(permissionRefreshInterval);
      window.removeEventListener('focus', handleImmediateSync);
      document.removeEventListener('visibilitychange', handleImmediateSync);
      window.removeEventListener('online', handleImmediateSync);
    };
  }, [isLoggedIn]);

  const handleLoginSuccess = (user: UserProfile) => {
    setCurrentUserState(user);
    setIsLoggedIn(true);
    syncDataFromStore();
    syncSharedDataFromCloud()
      .then(() => syncDataFromStore())
      .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
    syncCurrentUserPermissions()
      .then(() => syncDataFromStore())
      .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
  };

  const handleLogout = () => {
    logoutUser();
    setIsLoggedIn(false);
    setCurrentUserState(null);
    setSelectedPlayerId(null);
    setSelectedMatchId(null);
    setActiveLiveMatchId(null);
  };

  const selectedPlayer = selectedPlayerId ? players.find((p) => p.id === selectedPlayerId) ?? null : null;
  const selectedMatch = selectedMatchId ? matches.find((m) => m.id === selectedMatchId) ?? null : null;
  const activeLiveMatch = activeLiveMatchId ? matches.find((m) => m.id === activeLiveMatchId) ?? null : null;

  if (!isClient) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-[var(--mute)] text-sm">
        <div className="flex flex-col items-center gap-3">
          <div className="w-16 h-16 rounded-2xl bg-white p-2 shadow-lg border border-[var(--red)]/20 animate-pulse">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.png" alt="Cronomister" className="w-full h-full object-contain" />
          </div>
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--ink)]">
            <div className="w-3.5 h-3.5 border-2 border-[var(--red)] border-t-transparent rounded-full animate-spin" />
            <span>Cargando Cronomister Mareo...</span>
          </div>
        </div>
      </div>
    );
  }

  // Si no está autenticado, mostrar pantalla de inicio de sesión real (sin registro público)
  if (!isLoggedIn || !currentUser) {
    return <LoginView onLoginSuccess={handleLoginSuccess} />;
  }

  if (!currentTeam) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)] text-[var(--mute)] text-sm p-4 text-center">
        <div className="space-y-3">
          <p className="font-bold text-base text-[var(--ink)]">No tienes ningún equipo asignado actualmente.</p>
          <p className="text-xs">Contacta con el Entrenador Principal de Mareo para que te asigne a un equipo.</p>
          <button
            onClick={handleLogout}
            className="px-4 py-2 bg-[var(--red)] text-white text-xs font-bold rounded-xl"
          >
            Cerrar sesión
          </button>
        </div>
      </div>
    );
  }

  // Manejador de cambio de equipo
  const handleSelectTeam = (teamId: string) => {
    setCurrentTeamId(teamId);
    setSelectedPlayerId(null);
    setSelectedMatchId(null);
    setActiveLiveMatchId(null);
    syncDataFromStore();
    syncAttendanceFromCloud(teamId)
      .then(() => syncDataFromStore())
      .catch((error: unknown) => setCloudSyncErrorState((error as Error).message));
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex flex-col">
      {/* Cabecera unificada con acceso directo a Admin Panel para el entrenador */}
      <Header
        currentTeam={currentTeam}
        currentUser={currentUser}
        currentTab={currentTab}
        onTabChange={(tab) => {
          setCurrentTab(tab);
          setSelectedPlayerId(null);
          setSelectedMatchId(null);
          setActiveLiveMatchId(null);
        }}
        onOpenTeamSelector={() => setIsTeamSelectorOpen(true)}
        onOpenTeamSettings={() => setIsTeamSettingsOpen(true)}
        onOpenAdminPanel={() => setIsAdminPanelOpen(true)}
        onLogout={handleLogout}
      />
      {cloudSyncError && (
        <div role="alert" className="mx-auto mt-3 w-[calc(100%-2rem)] max-w-2xl rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800">
          <div className="flex items-center justify-between gap-3">
            <span>No se pudo sincronizar con Supabase: {cloudSyncError}</span>
            <button onClick={retryCloudSync} className="shrink-0 underline">Reintentar</button>
          </div>
        </div>
      )}

      {/* Contenedor Principal Responsive (Mobile First, Max-W-2xl centrado en escritorio) */}
      <main className="flex-1 max-w-2xl w-full mx-auto px-4 py-4">
        {/* Vista de Cronómetro en Vivo a pantalla completa */}
        {activeLiveMatch ? (
          <MatchLiveView
            match={activeLiveMatch}
            team={currentTeam}
            players={players}
            currentUser={currentUser}
            onExit={() => setActiveLiveMatchId(null)}
            onFinishMatch={() => {
              setActiveLiveMatchId(null);
              syncDataFromStore();
            }}
          />
        ) : selectedPlayer ? (
          /* Ficha de Jugador */
          <PlayerFichaView
            player={selectedPlayer}
            team={currentTeam}
            matches={matches}
            sessions={sessions}
            attendance={attendance}
            notes={notes}
            currentUser={currentUser}
            onBack={() => setSelectedPlayerId(null)}
            onRefresh={syncDataFromStore}
          />
        ) : selectedMatch ? (
          /* Detalle de Partido */
          <MatchDetailView
            match={selectedMatch}
            team={currentTeam}
            players={players}
            onBack={() => setSelectedMatchId(null)}
            onPlayLive={() => {
              setActiveLiveMatchId(selectedMatch.id);
            }}
            onRefresh={syncDataFromStore}
          />
        ) : currentTab === 'resumen' ? (
          /* Pestaña RESUMEN */
          <TeamSummaryView
            team={currentTeam}
            players={players}
            matches={matches}
            attendance={attendance}
            currentUser={currentUser}
            onNavigateTab={(tab) => setCurrentTab(tab)}
            onSelectMatchForLive={(m) => setActiveLiveMatchId(m.id)}
            onOpenSettings={() => setIsTeamSettingsOpen(true)}
            onSelectPlayer={(p) => setSelectedPlayerId(p.id)}
          />
        ) : currentTab === 'entreno' ? (
          /* Pestaña ENTRENO */
          <TrainingView team={currentTeam} players={players} />
        ) : currentTab === 'partidos' ? (
          /* Pestaña PARTIDOS */
          <MatchListView
            team={currentTeam}
            matches={matches}
            onSelectMatch={(m) => setSelectedMatchId(m.id)}
            onRefresh={syncDataFromStore}
          />
        ) : (
          /* Pestaña JUGADORES */
          <RosterView
            team={currentTeam}
            players={players}
            matches={matches}
            attendance={attendance}
            currentUser={currentUser}
            onSelectPlayer={(p) => setSelectedPlayerId(p.id)}
            onRefresh={syncDataFromStore}
          />
        )}
      </main>

      {/* Modales de Gestión */}
      <TeamSelectorModal
        isOpen={isTeamSelectorOpen}
        onClose={() => setIsTeamSelectorOpen(false)}
        teams={availableTeams}
        currentTeamId={currentTeam.id}
        onSelectTeam={handleSelectTeam}
        currentUser={currentUser}
        allUsers={allUsers}
        onOpenSettings={() => setIsTeamSettingsOpen(true)}
        onLogout={handleLogout}
      />

      <TeamSettingsModal
        isOpen={isTeamSettingsOpen}
        onClose={() => setIsTeamSettingsOpen(false)}
        team={currentTeam}
        currentUser={currentUser}
      />

      {/* Panel de Administración exclusivo del Entrenador Principal */}
      <AdminPanelModal
        isOpen={isAdminPanelOpen}
        onClose={() => setIsAdminPanelOpen(false)}
        currentUser={currentUser}
        teams={availableTeams}
        onRefresh={syncDataFromStore}
      />
    </div>
  );
}
