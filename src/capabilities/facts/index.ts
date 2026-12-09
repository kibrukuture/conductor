export {
  FACT_SCOPE_LIST,
  type FactQuery,
  type LatestFactInput,
  latestFact,
  listFacts,
  type PublishFactInput,
  publishFact,
} from "#src/capabilities/facts/adapters/fact-repository.ts";
export type { Fact, FactScope } from "#src/capabilities/facts/domain/fact.ts";
