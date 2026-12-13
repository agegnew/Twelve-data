// Pure calculation engine shared by the browser worker and the server.
// No network, database, DOM, React, provider or model imports belong here.
export { D, parseDecimal, sqrtDecimal, toDecimalString, type Dec } from './decimal.ts';
export { canonicalJson, queryHashInput, contentHashInput } from './canonical.ts';
export {
  ENGINE_VERSION,
  REASONS,
  evaluateSmaCross,
  evaluateSmaCrossBoth,
  isEligible,
  smaSeries,
  type CollectionEvaluation,
  type EndpointResult,
} from './smaCross.ts';
export * from './rules.ts';
export * from './nextClose.ts';
export * from './indicators.ts';
export * from './facts.ts';
export * from './outcomes.ts';
export * from './analysis.ts';
