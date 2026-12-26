/** Fachada do módulo: as rotas e os testes importam daqui; o código vive em cada arquivo. */
export type { PlanningContext } from './context';
export { getVision, listVisionHistory, createVision, updateVision } from './vision';
export { listStrategicAreas, createStrategicArea, updateStrategicArea } from './strategic-areas';
export { listStrategicGoals, createStrategicGoal, updateStrategicGoal } from './strategic-goals';
export { listCycles, getCycle, createCycle, updateCycle, transitionCycle } from './cycles';
export { getCapacityProfile, computeCapacity, saveCapacityProfile } from './capacity';
export { getPrioritization } from './prioritization';
export { simulate, compare, listScenarios, getScenario, createScenario } from './scenarios';
export { getIntelligenceIntegration } from './intelligence';
export { listReviews, getReview, saveReview, updateReview } from './reviews';
export { getDashboard } from './dashboard';
