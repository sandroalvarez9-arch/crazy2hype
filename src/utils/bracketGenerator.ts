import { supabase } from "@/integrations/supabase/client";

interface TeamStanding {
  teamId: string;
  teamName: string;
  poolName: string;
  wins: number;
  losses: number;
  setsWon: number;
  setsLost: number;
  setsDifferential: number;
  winPercentage: number;
}

interface PoolMatch {
  pool_name: string | null;
  status: string;
  team1_id: string | null;
  team2_id: string | null;
  sets_won_team1: number | null;
  sets_won_team2: number | null;
}

interface BracketMatch {
  tournament_id: string;
  round_number: number;
  match_number: number;
  team1_id: string | null;
  team2_id: string | null;
  referee_team_id: string | null;
  scheduled_time: string | null;
  court_number: number;
  tournament_phase: 'playoffs';
  bracket_position: string;
  status: 'scheduled' | 'completed';
  division?: string;
  skill_level?: string;
  winner_id?: string | null;
  completed_at?: string | null;
}

export async function generatePlayoffBrackets(
  tournamentId: string, 
  teamsPerPool: number
): Promise<{ success: boolean; message?: string; error?: string }> {
  try {
    // Get pool completion status first
    const { data: poolCompletionData } = await supabase
      .from('matches')
      .select('*')
      .eq('tournament_id', tournamentId)
      .eq('tournament_phase', 'pool_play')
      .order('pool_name');

    if (!poolCompletionData) {
      return { success: false, error: 'No pool play matches found' };
    }

    // Get team data with skill level and division info
    const { data: teams, error: teamsError } = await supabase
      .from('teams')
      .select('id, name, skill_level, division')
      .eq('tournament_id', tournamentId)
      .eq('check_in_status', 'checked_in');

    if (teamsError) throw teamsError;

    const teamLookup = (teams || []).reduce((acc, team) => {
      acc[team.id] = {
        name: team.name,
        skill_level: team.skill_level || 'open',
        division: team.division || 'open'
      };
      return acc;
    }, {} as Record<string, { name: string; skill_level: string; division: string }>);

    // Calculate advancement from each pool, grouped by division/skill level
    const poolStandings = calculateAllPoolStandings(poolCompletionData, teamLookup);
    
    // Group advancing teams by division and skill level
    const advancingTeamsByCategory = getAdvancingTeamsByCategory(poolStandings, teamsPerPool, teamLookup);

    if (Object.keys(advancingTeamsByCategory).length === 0) {
      return { success: false, error: 'No teams available to advance' };
    }

    // Get all teams for referee assignment (including non-advancing teams)
    const { data: allTeams } = await supabase
      .from('teams')
      .select('id, name, skill_level, division')
      .eq('tournament_id', tournamentId)
      .eq('check_in_status', 'checked_in');

    const allTeamLookup = (allTeams || []).reduce((acc, team) => {
      acc[team.id] = {
        name: team.name,
        skill_level: team.skill_level || 'open',
        division: team.division || 'open'
      };
      return acc;
    }, {} as Record<string, { name: string; skill_level: string; division: string }>);

    // Generate bracket matches for each category
    const allBracketMatches: BracketMatch[] = [];
    const bracketSummary: Array<{ category: string; matches: number; teams: number }> = [];

    for (const [category, advancingTeams] of Object.entries(advancingTeamsByCategory)) {
      const [division, skillLevel] = category.split('_');
      
      const categoryMatches = generateBracketMatchesForCategory(
        advancingTeams, 
        tournamentId, 
        poolStandings, 
        allTeamLookup,
        division,
        skillLevel
      );
      
      allBracketMatches.push(...categoryMatches);
      bracketSummary.push({
        category: `${division} ${skillLevel.toUpperCase()}`,
        matches: categoryMatches.length,
        teams: advancingTeams.length
      });
    }

    // Insert bracket matches
    const { error: insertError } = await supabase
      .from('matches')
      .insert(allBracketMatches);

    if (insertError) throw insertError;

    // Update tournament to mark brackets as generated
    const { error: updateError } = await supabase
      .from('tournaments')
      .update({ 
        brackets_generated: true,
        playoff_format: {
          advancement_per_pool: teamsPerPool,
          categories: bracketSummary,
          generated_at: new Date().toISOString()
        }
      })
      .eq('id', tournamentId);

    if (updateError) throw updateError;

    // Log the action
    await supabase.rpc('log_tournament_action', {
      tournament_id: tournamentId,
      action: 'brackets_generated',
      details: {
        advancement_per_pool: teamsPerPool,
        categories: bracketSummary,
        total_matches: allBracketMatches.length
      }
    });

    const categoryDetails = bracketSummary.map(s => `${s.category} (${s.teams} teams, ${s.matches} matches)`).join(', ');
    
    return { 
      success: true, 
      message: `Generated ${allBracketMatches.length} playoff matches across ${bracketSummary.length} categories: ${categoryDetails}` 
    };

  } catch (error) {
    console.error('Error generating playoff brackets:', error);
    return { 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    };
  }
}

function calculateAllPoolStandings(matches: PoolMatch[], teamLookup: Record<string, { name: string; skill_level: string; division: string }>): Record<string, TeamStanding[]> {
  const poolGroups = matches.reduce<Record<string, PoolMatch[]>>((acc, match) => {
    const poolName = match.pool_name || 'Pool';
    if (!acc[poolName]) acc[poolName] = [];
    acc[poolName].push(match);
    return acc;
  }, {});

  const poolStandings: Record<string, TeamStanding[]> = {};

  Object.entries(poolGroups).forEach(([poolName, poolMatches]) => {
    const teamStats: Record<string, Omit<TeamStanding, 'teamName' | 'poolName' | 'winPercentage' | 'setsDifferential'>> = {};

    // Initialize team stats
    poolMatches.forEach((match) => {
      [match.team1_id, match.team2_id].forEach((teamId) => {
        if (teamId && !teamStats[teamId]) {
          teamStats[teamId] = {
            teamId,
            wins: 0,
            losses: 0,
            setsWon: 0,
            setsLost: 0
          };
        }
      });
    });

    // Calculate stats from completed matches
    poolMatches.forEach((match) => {
      if (match.status === 'completed' && match.team1_id && match.team2_id) {
        const team1Stats = teamStats[match.team1_id];
        const team2Stats = teamStats[match.team2_id];

        const sets1 = match.sets_won_team1 || 0;
        const sets2 = match.sets_won_team2 || 0;

        team1Stats.setsWon += sets1;
        team1Stats.setsLost += sets2;
        team2Stats.setsWon += sets2;
        team2Stats.setsLost += sets1;

        if (sets1 > sets2) {
          team1Stats.wins++;
          team2Stats.losses++;
        } else if (sets2 > sets1) {
          team2Stats.wins++;
          team1Stats.losses++;
        }
      }
    });

    // Convert to standings
    poolStandings[poolName] = Object.values(teamStats)
      .map(stats => ({
        ...stats,
        teamName: teamLookup[stats.teamId]?.name || 'Unknown Team',
        poolName,
        winPercentage: stats.wins + stats.losses > 0 ? stats.wins / (stats.wins + stats.losses) : 0,
        setsDifferential: stats.setsWon - stats.setsLost
      }))
      .sort((a, b) => {
        if (a.winPercentage !== b.winPercentage) {
          return b.winPercentage - a.winPercentage;
        }
        if (a.setsDifferential !== b.setsDifferential) {
          return b.setsDifferential - a.setsDifferential;
        }
        return b.setsWon - a.setsWon;
      });
  });

  return poolStandings;
}

function getAdvancingTeamsByCategory(
  poolStandings: Record<string, TeamStanding[]>, 
  teamsPerPool: number,
  teamLookup: Record<string, { name: string; skill_level: string; division: string }>
): Record<string, TeamStanding[]> {
  const advancingTeamsByCategory: Record<string, TeamStanding[]> = {};

  Object.entries(poolStandings).forEach(([poolName, standings]) => {
    const poolAdvancers = teamsPerPool === 999 ? standings : standings.slice(0, teamsPerPool);
    const inferredCategory = inferCategoryFromPoolName(poolName);
    
    // Group advancing teams by division and skill level
    poolAdvancers.forEach(team => {
      const teamInfo = teamLookup[team.teamId];
      const division = teamInfo?.division || inferredCategory.division;
      const skillLevel = teamInfo?.skill_level || inferredCategory.skillLevel;

      if (division && skillLevel) {
        const categoryKey = `${division}_${skillLevel}`;
        
        if (!advancingTeamsByCategory[categoryKey]) {
          advancingTeamsByCategory[categoryKey] = [];
        }
        
        advancingTeamsByCategory[categoryKey].push(team);
      }
    });
  });

  // Sort teams within each category for seeding
  Object.keys(advancingTeamsByCategory).forEach(category => {
    advancingTeamsByCategory[category] = advancingTeamsByCategory[category].sort((a, b) => {
      // Pool winners first, then second place, etc.
      const aPoolPosition = Object.values(poolStandings).find(pool => 
        pool.some(team => team.teamId === a.teamId)
      )?.findIndex(team => team.teamId === a.teamId) || 0;
      
      const bPoolPosition = Object.values(poolStandings).find(pool => 
        pool.some(team => team.teamId === b.teamId)
      )?.findIndex(team => team.teamId === b.teamId) || 0;

      if (aPoolPosition !== bPoolPosition) {
        return aPoolPosition - bPoolPosition;
      }

      // Then by overall record
      if (a.winPercentage !== b.winPercentage) {
        return b.winPercentage - a.winPercentage;
      }
      if (a.setsDifferential !== b.setsDifferential) {
        return b.setsDifferential - a.setsDifferential;
      }
      return b.setsWon - a.setsWon;
    });
  });

  return advancingTeamsByCategory;
}

function inferCategoryFromPoolName(poolName: string): { division: string; skillLevel: string } {
  const parts = poolName.split('-').filter(Boolean);

  if (parts.length >= 3) {
    return {
      division: parts[0],
      skillLevel: parts.slice(1, -1).join('-') || 'open'
    };
  }

  if (parts.length === 2) {
    return {
      division: parts[0],
      skillLevel: parts[1] || 'open'
    };
  }

  return {
    division: 'open',
    skillLevel: parts[0] || 'open'
  };
}

function generateBracketMatchesForCategory(
  advancingTeams: TeamStanding[], 
  tournamentId: string, 
  poolStandings: Record<string, TeamStanding[]>,
  allTeamLookup: Record<string, { name: string; skill_level: string; division: string }>,
  division: string,
  skillLevel: string
): BracketMatch[] {
  const numTeams = advancingTeams.length;

  if (numTeams < 2) {
    return [];
  }
  
  // Find the next power of 2 that fits all teams
  const bracketSize = Math.pow(2, Math.ceil(Math.log2(numTeams)));
  const matches: BracketMatch[] = [];

  // Calculate number of rounds
  const totalRounds = Math.log2(bracketSize);

  // Find non-advancing teams in this category to use as early-round referees
  const refereeCandidates = findRefereeCandidatesForCategory(poolStandings, advancingTeams, division, skillLevel, allTeamLookup);

  // Generate first round matches with bracket-aware seeding and referee assignment
  const firstRoundMatches = generateFirstRoundMatchesForCategory(
    advancingTeams,
    bracketSize,
    tournamentId,
    refereeCandidates.map(team => team.teamId),
    division,
    skillLevel
  );
  matches.push(...firstRoundMatches);

  // Generate subsequent rounds (empty matches that will be filled as previous rounds complete)
  for (let round = 2; round <= totalRounds; round++) {
    const matchesInRound = Math.pow(2, totalRounds - round);
    
    for (let matchNum = 1; matchNum <= matchesInRound; matchNum++) {
      const bracketPosition = getBracketPositionName(round, matchNum, totalRounds, division, skillLevel);
      
      matches.push({
        tournament_id: tournamentId,
        round_number: round,
        match_number: matchNum,
        team1_id: null,
        team2_id: null,
        referee_team_id: null,
        scheduled_time: null,
        court_number: 1,
        tournament_phase: 'playoffs',
        bracket_position: bracketPosition,
        status: 'scheduled',
        division,
        skill_level: skillLevel,
        winner_id: null,
        completed_at: null,
      });
    }
  }

  autoAdvanceByeTeams(matches);

  return matches;
}

function generateFirstRoundMatchesForCategory(
  teams: TeamStanding[],
  bracketSize: number,
  tournamentId: string,
  refereeTeamIds: string[],
  division: string,
  skillLevel: string
): BracketMatch[] {
  const matches: BracketMatch[] = [];
  const seededSlotOrder = generateSeedSlotOrder(bracketSize);
  const slottedTeams = seededSlotOrder.map((seedNumber) => teams[seedNumber - 1] || null);
  const numFirstRoundMatches = bracketSize / 2;
  let refereeIndex = 0;

  for (let i = 0; i < numFirstRoundMatches; i++) {
    const higherSeed = slottedTeams[i * 2] || null;
    const lowerSeed = slottedTeams[i * 2 + 1] || null;
    const hasPlayableMatch = Boolean(higherSeed && lowerSeed);
    const refereeTeamId = hasPlayableMatch && refereeTeamIds.length > 0
      ? refereeTeamIds[refereeIndex++ % refereeTeamIds.length]
      : null;

    if (higherSeed || lowerSeed) {
      matches.push({
        tournament_id: tournamentId,
        round_number: 1,
        match_number: i + 1,
        team1_id: higherSeed?.teamId || null,
        team2_id: lowerSeed?.teamId || null,
        referee_team_id: refereeTeamId,
        scheduled_time: null,
        court_number: (i % 4) + 1,
        tournament_phase: 'playoffs',
        bracket_position: `${division} ${skillLevel.toUpperCase()} - Round 1 - Match ${i + 1}`,
        status: 'scheduled',
        division,
        skill_level: skillLevel,
        winner_id: null,
        completed_at: null,
      });
    }
  }

  return matches;
}

function findRefereeCandidatesForCategory(
  poolStandings: Record<string, TeamStanding[]>, 
  advancingTeams: TeamStanding[], 
  division: string, 
  skillLevel: string,
  allTeamLookup: Record<string, { name: string; skill_level: string; division: string }>
): TeamStanding[] {
  const categoryTeams: TeamStanding[] = [];

  Object.values(poolStandings).forEach((standings) => {
    standings.forEach((team) => {
      const teamInfo = allTeamLookup[team.teamId];
      if (teamInfo?.division === division && teamInfo?.skill_level === skillLevel) {
        categoryTeams.push(team);
      }
    });
  });

  categoryTeams.sort((a, b) => {
    const aPoolPosition = Object.values(poolStandings).find((pool) =>
      pool.some((team) => team.teamId === a.teamId)
    )?.findIndex((team) => team.teamId === a.teamId) || 0;

    const bPoolPosition = Object.values(poolStandings).find((pool) =>
      pool.some((team) => team.teamId === b.teamId)
    )?.findIndex((team) => team.teamId === b.teamId) || 0;

    if (aPoolPosition !== bPoolPosition) {
      return aPoolPosition - bPoolPosition;
    }

    if (a.winPercentage !== b.winPercentage) {
      return b.winPercentage - a.winPercentage;
    }
    if (a.setsDifferential !== b.setsDifferential) {
      return b.setsDifferential - a.setsDifferential;
    }
    return b.setsWon - a.setsWon;
  });

  const advancingTeamIds = new Set(advancingTeams.map((team) => team.teamId));
  return categoryTeams.filter((team) => !advancingTeamIds.has(team.teamId));
}

function generateSeedSlotOrder(bracketSize: number): number[] {
  if (bracketSize <= 1) {
    return [1];
  }

  let order = [1, 2];
  let currentSize = 2;

  while (currentSize < bracketSize) {
    const nextSize = currentSize * 2;
    order = order.flatMap((seed) => [seed, nextSize + 1 - seed]);
    currentSize = nextSize;
  }

  return order;
}

function autoAdvanceByeTeams(matches: BracketMatch[]) {
  const matchLookup = new Map(matches.map((match) => [`${match.round_number}-${match.match_number}`, match]));
  const firstRoundMatches = matches
    .filter((match) => match.round_number === 1)
    .sort((a, b) => a.match_number - b.match_number);

  firstRoundMatches.forEach((match) => {
    const hasTeam1 = Boolean(match.team1_id);
    const hasTeam2 = Boolean(match.team2_id);

    if (hasTeam1 === hasTeam2) {
      return;
    }

    const winnerId = match.team1_id || match.team2_id;
    if (!winnerId) {
      return;
    }

    match.status = 'completed';
    match.winner_id = winnerId;
    match.completed_at = new Date().toISOString();

    const nextRoundKey = `${match.round_number + 1}-${Math.ceil(match.match_number / 2)}`;
    const nextRoundMatch = matchLookup.get(nextRoundKey);

    if (!nextRoundMatch) {
      return;
    }

    if (match.match_number % 2 === 1) {
      nextRoundMatch.team1_id = winnerId;
    } else {
      nextRoundMatch.team2_id = winnerId;
    }
  });
}

function getBracketPositionName(round: number, matchNumber: number, totalRounds: number, division?: string, skillLevel?: string): string {
  const prefix = division && skillLevel ? `${division} ${skillLevel.toUpperCase()} - ` : '';
  
  if (round === totalRounds) {
    return `${prefix}Final`;
  } else if (round === totalRounds - 1) {
    return `${prefix}${matchNumber === 1 ? 'Semifinal A' : 'Semifinal B'}`;
  } else if (round === totalRounds - 2) {
    return `${prefix}Quarterfinal ${matchNumber}`;
  } else {
    return `${prefix}Round ${round} - Match ${matchNumber}`;
  }
}