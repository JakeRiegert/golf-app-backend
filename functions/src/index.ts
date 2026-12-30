import './config';

// Every callable from the original AWS design is ported (plan Phase 4).
export {
  assignTournamentPlayerCallable as assignTournamentPlayer,
  chooseTeamCallable as chooseTeam,
} from './assignment';
export { followTournamentCallable as followTournament } from './followers';
export { getCourseCallable as getCourse, searchCoursesCallable as searchCourses } from './courses';
export { setGroupsCallable as setGroups } from './groups';
export { rebuildRecapCallable as rebuildRecap } from './recap';
export { setMyHandicapCallable as setMyHandicap } from './handicap';
export { startTournamentCallable as startTournament } from './lifecycle';
export { upsertPlayerProfile } from './players';
export { joinTournamentCallable as joinTournament, removePlayerCallable as removePlayer } from './roster';
export {
  createRoundCallable as createRound,
  deleteRoundCallable as deleteRound,
  updateRoundCallable as updateRound,
} from './rounds';
export {
  cancelRoundCallable as cancelRound,
  correctScoreCallable as correctScore,
  endRoundCallable as endRound,
  finishCardCallable as finishCard,
  markIncompleteCallable as markIncomplete,
  setPlayingHandicapCallable as setPlayingHandicap,
} from './roundEnd';
export { setRoundPlayersCallable as setRoundPlayers } from './roundPlayers';
export { startRoundCallable as startRound } from './roundStart';
export {
  concedeHoleCallable as concedeHole,
  setMatchDecisionCallable as setMatchDecision,
  setRoundMatchCallable as setRoundMatch,
  undoConcessionCallable as undoConcession,
} from './matchActions';
export { setTeamPotCallable as setTeamPot, setTeamPotTiebreakCallable as setTeamPotTiebreak } from './teamPot';
export { setRoundTeamPointsCallable as setRoundTeamPoints, setTeamCompetitionCallable as setTeamCompetition } from './teamPoints';
export { setRoundSkinsCallable as setRoundSkins, setSkinsEntryCallable as setSkinsEntry } from './skins';
export { setTournamentSkinsCallable as setTournamentSkins } from './skinsPlan';
export { fixGroupSkinsLineupCallable as fixGroupSkinsLineup, setGroupSkinsCallable as setGroupSkins, setGroupSkinsEntryCallable as setGroupSkinsEntry } from './groupSkins';
export {
  markSkinsPaymentCallable as markSkinsPayment,
  setSkinsMoneyVisibilityCallable as setSkinsMoneyVisibility,
  undoSkinsPaymentCallable as undoSkinsPayment,
} from './skinsBoard';
export { onSubmissionCreated } from './submissions';
export {
  createTeamsCallable as createTeams,
  deleteTeamCallable as deleteTeam,
  updateTeamCallable as updateTeam,
} from './teams';
export {
  assignCoAdminCallable as assignCoAdmin,
  updateTournamentCallable as updateTournament,
} from './tournamentAdmin';
export { createTournamentCallable as createTournament } from './tournaments';
