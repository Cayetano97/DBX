// Messages between the plan page (a webview in an editor tab) and the extension host.
import type { EngineKind } from '../worker/protocol.ts';
import type { Plan } from './plan.ts';

export interface PlanPageInit {
  /** What the tab says: the connection and what was explained. */
  title: string;
  connection: string;
  environment?: string;
  engine: EngineKind;
  /** The statement that was explained. */
  sql: string;
  plan: Plan;
}

export type ToPlan = { type: 'plan'; init: PlanPageInit };

export type FromPlan = { type: 'ready' } | { type: 'copy'; text: string; what: string } | { type: 'log'; message: string };
