-- Migration 012: Add friendly test match ("de prueba") to Pre C if not already present
UPDATE team_app_state AS team_state
SET state = jsonb_set(
  jsonb_set(
    team_state.state,
    '{matches}',
    coalesce(team_state.state->'matches', '[]'::jsonb) || jsonb_build_array(
      jsonb_build_object(
        'id', 'm-prec-prueba',
        'teamId', 'team-prec',
        'round', 1,
        'date', '2026-12-01',
        'rival', 'de prueba',
        'isHome', true,
        'matchType', 'friendly',
        'halfDurationMinutes', 2,
        'status', 'scheduled',
        'generalNote', 'Partido de prueba para validar titulares, cronómetro, cambios, descanso automático y acta manual.',
        'records', '{}'::jsonb,
        'createdAt', '2026-12-01T09:00:00Z'
      )
    ),
    true
  ),
  '{updatedAt}',
  to_jsonb(now()::text),
  true
),
updated_at = now()
WHERE team_state.team_id = 'team-prec'
  AND jsonb_typeof(team_state.state->'matches') = 'array'
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(team_state.state->'matches') AS match_item
    WHERE match_item->>'id' = 'm-prec-prueba'
  );
