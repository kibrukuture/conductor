/** Waits for the pull request gate without holding the tick longer than asked. */
export async function awaitGateState(
  gate: { gateState(prNumber: number): Promise<"pending" | "success" | "failure"> },
  prNumber: number,
  waitMs: number,
  pollMs: number,
): Promise<"pending" | "success" | "failure"> {
  const deadlineMs = Date.now() + waitMs;
  let state = await gate.gateState(prNumber);
  while (state === "pending" && Date.now() < deadlineMs) {
    await Bun.sleep(pollMs);
    state = await gate.gateState(prNumber);
  }
  return state;
}
