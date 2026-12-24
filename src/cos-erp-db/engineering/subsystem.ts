import { initEngineeringStore } from './store.js';
import { initEngineeringPerformance } from './performance.js';
import { initEngineeringOrchestration } from './orchestration.js';

export function initEngineeringSubsystem(userDataDir: string): void {
  initEngineeringStore(userDataDir);
  initEngineeringPerformance(userDataDir);
  initEngineeringOrchestration(userDataDir);
}
