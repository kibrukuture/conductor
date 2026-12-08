export interface PriorPlanFacts {
  readonly id: string;
  readonly branch: string;
  readonly isMerged: boolean;
  readonly isAbandoned: boolean;
}

/** A prior plan blocks the next one until its branch is merged or abandoned. */
export function priorPlanBlockers(plans: readonly PriorPlanFacts[]): string[] {
  return plans.filter((plan) => !plan.isMerged && !plan.isAbandoned).map((plan) => plan.id);
}

function main(argv: readonly string[]): number {
  if (argv.includes("--fixture")) {
    const name = argv[argv.indexOf("--fixture") + 1];
    if (name !== "unmerged-prior") {
      console.error(`unknown fixture ${name}`);
      return 1;
    }
    const blockers = priorPlanBlockers([
      { id: "prior", branch: "conductor/prior", isMerged: false, isAbandoned: false },
    ]);
    if (blockers.length === 0) {
      console.error("the unmerged prior fixture was not refused");
      return 1;
    }
    console.error(`refused: plan ${blockers[0]} has an unmerged branch`);
    return 1;
  }
  console.error("usage: bun run scripts/merge-gate.ts --fixture unmerged-prior");
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
