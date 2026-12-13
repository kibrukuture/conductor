import type { FixedBehaviour } from "#src/shared/fixed-behaviour.ts";
import type { OwnerSettings } from "#src/shared/owner-settings.ts";

export type { BudgetLimits, OpenCodeProvider, OpenCodeSettings } from "#src/shared/owner-settings.ts";

/** What the engine works with: the owner's few choices, and Conductor's own fixed behaviour. */
export type ConductorConfig = OwnerSettings & FixedBehaviour;
