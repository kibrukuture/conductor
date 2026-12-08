import type { FinishRequest } from "#src/capabilities/truth/application/plan-finish.ts";

/** Polls the required gate until it settles or the wait budget runs out. */
export async function awaitGateState(
  request: FinishRequest,
  prNumber: number,
): Promise<"pending" | "success" | "failure"> {
  const deadlineMs = Date.now() + (request.waitMs ?? 0);
  let gate = await request.port.gateState(prNumber);
  while (gate === "pending" && Date.now() < deadlineMs) {
    await Bun.sleep(request.pollMs ?? 5_000);
    gate = await request.port.gateState(prNumber);
  }
  return gate;
}
