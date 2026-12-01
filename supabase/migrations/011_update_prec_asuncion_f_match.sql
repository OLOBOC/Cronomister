-- Migration 011: Update Pre C match 9 against Asunción C.F. "F" (round 9, 2026-11-28)
-- Result: 3-3 (Mareo 3 - 3 Asunción C.F. "F")
-- Status: finished
-- Minutes:
--   Unai (50) - p-1
--   Mario (50) - p-2
--   Martín (37) - p-4
--   Gino (32) - p-6
--   Pepe / José Díaz (27) - p-3
--   Aitor (27) - p-8
--   Gonzalo (24) - p-5
--   Jorge (3) - p-10
-- Uncalled / Not played (0 mins):
--   Salvador (p-7), Aleister (p-9), Tokyo (p-11)
-- Total minutes: 250 min (5 players x 50 min)

UPDATE team_app_state AS team_state
SET state = jsonb_set(
  jsonb_set(
    team_state.state,
    '{matches}',
    (
      SELECT jsonb_agg(
        CASE
          WHEN match_item->>'id' = 'm-prec-9' OR (match_item->>'round' = '9' AND match_item->>'rival' ILIKE '%Asunci%F%') THEN
            jsonb_set(
              jsonb_set(
                jsonb_set(
                  jsonb_set(
                    jsonb_set(
                      match_item,
                      '{status}',
                      '"finished"'::jsonb,
                      true
                    ),
                    '{scoreMareo}',
                    '3'::jsonb,
                    true
                  ),
                  '{scoreRival}',
                  '3'::jsonb,
                  true
                ),
                '{generalNote}',
                '"Empate 3-3."'::jsonb,
                true
              ),
              '{records}',
              coalesce(match_item->'records', '{}'::jsonb) || jsonb_build_object(
                'p-1', jsonb_build_object('playerId', 'p-1', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-1'->>'isStarter')::boolean, false), 'minutes', 50, 'source', 'manual'),
                'p-2', jsonb_build_object('playerId', 'p-2', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-2'->>'isStarter')::boolean, false), 'minutes', 50, 'source', 'manual'),
                'p-3', jsonb_build_object('playerId', 'p-3', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-3'->>'isStarter')::boolean, false), 'minutes', 27, 'source', 'manual'),
                'p-4', jsonb_build_object('playerId', 'p-4', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-4'->>'isStarter')::boolean, false), 'minutes', 37, 'source', 'manual'),
                'p-5', jsonb_build_object('playerId', 'p-5', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-5'->>'isStarter')::boolean, false), 'minutes', 24, 'source', 'manual'),
                'p-6', jsonb_build_object('playerId', 'p-6', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-6'->>'isStarter')::boolean, false), 'minutes', 32, 'source', 'manual'),
                'p-7', jsonb_build_object('playerId', 'p-7', 'status', 'X', 'isStarter', false, 'minutes', 0, 'source', 'manual'),
                'p-8', jsonb_build_object('playerId', 'p-8', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-8'->>'isStarter')::boolean, false), 'minutes', 27, 'source', 'manual'),
                'p-9', jsonb_build_object('playerId', 'p-9', 'status', 'X', 'isStarter', false, 'minutes', 0, 'source', 'manual'),
                'p-10', jsonb_build_object('playerId', 'p-10', 'status', 'J', 'isStarter', coalesce((match_item->'records'->'p-10'->>'isStarter')::boolean, false), 'minutes', 3, 'source', 'manual'),
                'p-11', jsonb_build_object('playerId', 'p-11', 'status', 'X', 'isStarter', false, 'minutes', 0, 'source', 'manual')
              ),
              true
            )
          ELSE match_item
        END
        ORDER BY ordinal
      )
      FROM jsonb_array_elements(team_state.state->'matches')
        WITH ORDINALITY AS matches(match_item, ordinal)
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
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(team_state.state->'matches') AS match_item
    WHERE match_item->>'id' = 'm-prec-9' OR (match_item->>'round' = '9' AND match_item->>'rival' ILIKE '%Asunci%F%')
  );
