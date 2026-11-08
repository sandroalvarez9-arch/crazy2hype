export interface PublicTournamentLike {
  start_date?: string | null;
  end_date?: string | null;
  status?: string | null;
}

export function isUpcomingOrInProgressTournament(tournament: PublicTournamentLike, now = new Date()): boolean {
  if (!tournament.end_date) return true;

  const endDate = new Date(tournament.end_date);
  if (Number.isNaN(endDate.getTime())) return true;

  return endDate >= now;
}

export function shouldShowOnPublicTournamentLists(tournament: PublicTournamentLike, now = new Date()): boolean {
  return isUpcomingOrInProgressTournament(tournament, now);
}
