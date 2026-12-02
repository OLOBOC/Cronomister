import { describe, it, expect, beforeEach } from 'vitest';

const storageMap = new Map<string, string>();
const localStorageMock = {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => storageMap.set(key, value),
  removeItem: (key: string) => storageMap.delete(key),
  clear: () => storageMap.clear(),
};

// Polyfill window y localStorage en Node
// @ts-expect-error Mock for tests
globalThis.localStorage = localStorageMock;
// @ts-expect-error Mock for tests
globalThis.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
};

import {
  initStore,
  getMatches,
  getMatchById,
  updateMatch,
  deleteMatch,
  saveMatchManualActa,
  resetMatchToScheduled,
  appendMatchEvent,
  getMatchEvents,
  getPlayers,
  updatePlayer,
  deletePlayer,
  setCurrentUser,
  setAttendanceRecord,
  getAttendance,
} from './storage';

describe('Gestión y edición de partidos y jugadores', () => {
  beforeEach(() => {
    localStorageMock.clear();
    initStore();
    setCurrentUser('user-coach-1'); // Admin
  });

  it('permite actualizar un partido y restablecerlo a pendiente eliminando el marcador', () => {
    const matches = getMatches('team-prec');
    expect(matches.length).toBeGreaterThan(0);

    const match = matches[0];
    // Primero simular que se guardó finalizado con marcador
    updateMatch(match.id, {
      status: 'finished',
      scoreMareo: 3,
      scoreRival: 1,
    });

    let updatedList = getMatches('team-prec');
    let target = updatedList.find((m) => m.id === match.id);
    expect(target?.status).toBe('finished');
    expect(target?.scoreMareo).toBe(3);
    expect(target?.scoreRival).toBe(1);

    // Ahora restablecer a pendiente eliminando el marcador
    updateMatch(match.id, {
      status: 'scheduled',
      scoreMareo: null,
      scoreRival: null,
    });

    updatedList = getMatches('team-prec');
    target = updatedList.find((m) => m.id === match.id);
    expect(target?.status).toBe('scheduled');
    expect(target?.scoreMareo).toBeUndefined();
    expect(target?.scoreRival).toBeUndefined();
  });

  it('permite eliminar un partido de la lista', () => {
    const initialMatches = getMatches('team-prec');
    const matchToDelete = initialMatches[initialMatches.length - 1];

    const result = deleteMatch(matchToDelete.id);
    expect(result).toBe(true);

    const finalMatches = getMatches('team-prec');
    expect(finalMatches.find((m) => m.id === matchToDelete.id)).toBeUndefined();
    expect(finalMatches.length).toBe(initialMatches.length - 1);
  });

  it('permite modificar los datos de un jugador', () => {
    const players = getPlayers('team-prec');
    expect(players.length).toBeGreaterThan(0);
    const player = players[0];

    const updated = updatePlayer(player.id, {
      fullName: 'Pelayo Modificado',
      dorsal: 99,
      position: 'Portero',
    });
    expect(updated).toBe(true);

    const reloaded = getPlayers('team-prec').find((p) => p.id === player.id);
    expect(reloaded?.fullName).toBe('Pelayo Modificado');
    expect(reloaded?.dorsal).toBe(99);
    expect(reloaded?.position).toBe('Portero');
  });

  it('permite eliminar un jugador de la plantilla', () => {
    const initialPlayers = getPlayers('team-prec');
    const playerToDelete = initialPlayers[0];

    const deleted = deletePlayer(playerToDelete.id);
    expect(deleted).toBe(true);

    const finalPlayers = getPlayers('team-prec');
    expect(finalPlayers.find((p) => p.id === playerToDelete.id)).toBeUndefined();
    expect(finalPlayers.length).toBe(initialPlayers.length - 1);
  });

  it('inicializa la plantilla oficial de Debutantes A con los 9 jugadores solicitados', () => {
    const debaPlayers = getPlayers('team-deba');
    expect(debaPlayers.length).toBe(9);

    const names = debaPlayers.map((p) => p.fullName);
    expect(names).toContain('Nicolás Abella Rodríguez');
    expect(names).toContain('Martín Álvarez Menéndez');
    expect(names).toContain('José Díaz Díaz (Pepe)');
    expect(names).toContain('Manuel Asensio Huete');
    expect(names).toContain('Martín Díaz Rodríguez');
    expect(names).toContain('Alonso Jorge France González');
    expect(names).toContain('Jorge');
    expect(names).toContain('Daniel Martínez Swida');
    expect(names).toContain('Ander Vázquez Fernández');

    // Verificar vinculación de jugadores dobles
    const martin = debaPlayers.find((p) => p.id === 'p-da-martin-alvarez');
    expect(martin?.linkedPlayerId).toBe('p-4');

    const jose = debaPlayers.find((p) => p.id === 'p-da-jose-diaz');
    expect(jose?.linkedPlayerId).toBe('p-3');
  });

  it('actualiza Debutantes A a 20 minutos por parte desde la versión anterior', () => {
    const teams = JSON.parse(localStorageMock.getItem('cronomister_teams') || '[]');
    const debutantes = teams.find((team: { id: string }) => team.id === 'team-deba');
    debutantes.settings.halfDurationMinutes = 25;
    localStorageMock.setItem('cronomister_teams', JSON.stringify(teams));
    localStorageMock.setItem('cronomister_store_version', 'cronomister_v9_deba_duration_codema');

    initStore();

    const updatedTeam = JSON.parse(localStorageMock.getItem('cronomister_teams') || '[]')
      .find((team: { id: string }) => team.id === 'team-deba');
    expect(updatedTeam.settings.halfDurationMinutes).toBe(20);
  });

  it('sincroniza automáticamente la asistencia de jugadores con doble equipo', () => {
    // Pasar lista para Martín Álvarez en Pre C
    const testDate = '2026-11-12';
    setAttendanceRecord(`prec-${testDate}`, 'p-4', 'S');

    // Verificar en Debutantes A para el jugador vinculado p-da-martin-alvarez
    const debaAtt = getAttendance('team-deba');
    const martinDebaRecord = debaAtt.find((a) => a.playerId === 'p-da-martin-alvarez');
    expect(martinDebaRecord).toBeDefined();
    expect(martinDebaRecord?.status).toBe('S');
  });

  it('carga los minutos oficiales de Pre C contra Asunción C.F. "F" (J9)', () => {
    const asuncionF = getMatches('team-prec').find((m) => m.id === 'm-prec-9');
    expect(asuncionF).toBeDefined();
    expect(asuncionF?.status).toBe('finished');
    expect(asuncionF?.scoreMareo).toBe(3);
    expect(asuncionF?.scoreRival).toBe(3);
    expect(asuncionF?.records['p-1']?.minutes).toBe(50);
    expect(asuncionF?.records['p-2']?.minutes).toBe(50);
    expect(asuncionF?.records['p-4']?.minutes).toBe(37);
    expect(asuncionF?.records['p-6']?.minutes).toBe(32);
    expect(asuncionF?.records['p-3']?.minutes).toBe(27);
    expect(asuncionF?.records['p-8']?.minutes).toBe(27);
    expect(asuncionF?.records['p-5']?.minutes).toBe(24);
    expect(asuncionF?.records['p-10']?.minutes).toBe(3);
    expect(asuncionF?.records['p-7']?.status).toBe('X');
    expect(asuncionF?.records['p-9']?.status).toBe('X');
    expect(asuncionF?.records['p-11']?.status).toBe('X');
  });

  it('incluye el partido "de prueba" (2x25 min oficial Pre C), permite editar su acta manualmente y reiniciarlo', () => {
    const prueba = getMatches('team-prec').find((m) => m.id === 'm-prec-prueba');
    expect(prueba).toBeDefined();
    expect(prueba?.rival).toBe('de prueba');
    expect(prueba?.matchType).toBe('friendly');
    expect(prueba?.halfDurationMinutes).toBeUndefined();
    expect(prueba?.status).toBe('scheduled');

    // Simular guardado manual de acta (incluso dejando estado inicial scheduled, debe pasar a finished al tener minutos)
    const saved = saveMatchManualActa('m-prec-prueba', {
      status: 'scheduled',
      scoreMareo: 4,
      scoreRival: 2,
      records: {
        'p-1': { status: 'J', isStarter: true, minutes: 4 },
        'p-2': { status: 'J', isStarter: true, minutes: 4 },
        'p-7': { status: 'X', isStarter: false, minutes: 0 },
      },
    });
    expect(saved).not.toBeNull();
    expect(saved?.status).toBe('finished');
    expect(saved?.scoreMareo).toBe(4);
    expect(saved?.scoreRival).toBe(2);
    expect(saved?.records['p-1']?.minutes).toBe(4);
    expect(saved?.records['p-1']?.source).toBe('manual');
    expect(saved?.records['p-7']?.status).toBe('X');

    // Modificar acta ya finalizada (debe persistir inmediatamente)
    const updated = saveMatchManualActa('m-prec-prueba', {
      status: 'finished',
      scoreMareo: 5,
      scoreRival: 3,
      records: {
        'p-1': { status: 'J', isStarter: true, minutes: 3 },
        'p-2': { status: 'J', isStarter: true, minutes: 4 },
      },
    });
    expect(updated?.scoreMareo).toBe(5);
    expect(updated?.scoreRival).toBe(3);

    const reloaded = getMatchById('m-prec-prueba');
    expect(reloaded?.scoreMareo).toBe(5);
    expect(reloaded?.scoreRival).toBe(3);
    expect(reloaded?.records['p-1']?.minutes).toBe(3);

    // Registrar evento de prueba y verificar que resetMatchToScheduled lo limpia todo
    appendMatchEvent({
      matchId: 'm-prec-prueba',
      period: 1,
      type: 'MATCH_START',
      starterPlayerIds: ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'],
      matchSecond: 0,
      comment: 'Inicio prueba',
    });
    expect(getMatchEvents('m-prec-prueba').length).toBe(1);

    expect(resetMatchToScheduled('m-prec-prueba')).toBe(true);
    const reset = getMatchById('m-prec-prueba');
    expect(reset?.status).toBe('scheduled');
    expect(reset?.scoreMareo).toBeUndefined();
    expect(reset?.records).toEqual({});
    expect(getMatchEvents('m-prec-prueba').length).toBe(0);
  });

  it('impide a un delegado sin edit_past_data modificar el acta de un partido finalizado', () => {
    saveMatchManualActa('m-prec-prueba', {
      status: 'finished',
      scoreMareo: 2,
      scoreRival: 1,
      records: {
        'p-1': { status: 'J', isStarter: true, minutes: 4 },
      },
    });

    setCurrentUser('user-delegate-1');
    expect(() =>
      saveMatchManualActa('m-prec-prueba', {
        status: 'finished',
        scoreMareo: 9,
        scoreRival: 0,
        records: {
          'p-1': { status: 'J', isStarter: true, minutes: 4 },
        },
      })
    ).toThrowError(/Acceso denegado/);
  });
});
