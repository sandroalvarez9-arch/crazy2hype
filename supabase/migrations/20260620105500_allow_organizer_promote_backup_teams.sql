-- Allow tournament organizers to promote backup teams into the main teams table.
-- Existing team insert policy only allows auth.uid() = captain_id, which blocks organizer-driven promotion.

CREATE POLICY "Tournament organizers can insert teams in their tournaments"
ON public.teams
FOR INSERT
TO authenticated
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.tournaments t
    WHERE t.id = teams.tournament_id
      AND t.organizer_id = auth.uid()
  )
);

CREATE POLICY "Tournament organizers can update teams in their tournaments"
ON public.teams
FOR UPDATE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.tournaments t
    WHERE t.id = teams.tournament_id
      AND t.organizer_id = auth.uid()
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM public.tournaments t
    WHERE t.id = teams.tournament_id
      AND t.organizer_id = auth.uid()
  )
);

CREATE POLICY "Tournament organizers can delete teams in their tournaments"
ON public.teams
FOR DELETE
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM public.tournaments t
    WHERE t.id = teams.tournament_id
      AND t.organizer_id = auth.uid()
  )
);
