-- Migration 014: Remove seeded test match and sample tournament matches
UPDATE team_app_state AS team_state
SET state = jsonb_set(
  jsonb_set(
    team_state.state,
    '{matches}',
    coalesce(
      (
        SELECT jsonb_agg(match_item ORDER BY ordinal)
        FROM jsonb_array_elements(team_state.state->'matches')
          WITH ORDINALITY AS matches(match_item, ordinal)
        WHERE match_item->>'id' NOT IN ('m-prec-prueba', 'm-prec-torneo-1', 'm-deba-torneo-1')
      ),
      '[]'::jsonb
    ),
    true
  ),
  '{updatedAt}',
  to_jsonb(now()::text),
  true
),
updated_at = now()
WHERE team_state.team_id IN ('team-prec', 'team-deba')
  AND jsonb_typeof(team_state.state->'matches') = 'array'
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(team_state.state->'matches') AS match_item
    WHERE match_item->>'id' IN ('m-prec-prueba', 'm-prec-torneo-1', 'm-deba-torneo-1')
  );
