import { drawIdeas } from "#src/app/live/run-frame.ts";
import type { RunSnapshot } from "#src/app/live/run-snapshot.ts";
import type { Conductor } from "#src/engine/service.ts";
import { ConductorError, textOf, ulid } from "#src/shared/core.ts";

const BUILD_WORD = "BUILD";
const ANSWER_LIMIT_MS = 5 * 60_000;
const POLL_MS = 300;
const SMALL_TALK_WORDS = 3;

/** A question or a very short remark is read by the agent first; anything else is an order. */
export function isMaybeQuestion(text: string): boolean {
  const trimmedText = text.trim();
  return trimmedText.endsWith("?") || trimmedText.split(/\s+/).length <= SMALL_TALK_WORDS;
}

/**
 * Asks the agent, which may read the project but change nothing. Null means
 * the owner wants something built, so the message is an order after all.
 */
export async function answerOwner(
  conductor: Conductor,
  request: { readonly text: string; readonly files: readonly string[]; readonly snapshot: RunSnapshot },
): Promise<string | null> {
  const { runtime } = conductor;
  if (!runtime.createSession || !runtime.poll) throw new ConductorError("internal", "this agent cannot answer");
  const session = await runtime.createSession({ id: "chat", rootPath: conductor.workspaceRoot }, { title: "Question" });
  const runId = `ask_${ulid()}`;
  await runtime.sendPrompt(session.id, questionPrompt(request.text, request.snapshot), {
    idempotencyKey: runId,
    files: request.files,
  });
  const endAt = Date.now() + ANSWER_LIMIT_MS;
  while (Date.now() < endAt) {
    const event = (await runtime.poll([{ sessionId: session.id, runId }])).at(0);
    if (event) {
      const reply = event.payload["summary"];
      if (event.type !== "turn_completed" || typeof reply !== "string") {
        throw new ConductorError("internal", textOf(event.payload["error"]) || "the agent gave no answer");
      }
      return reply.trim().startsWith(BUILD_WORD) ? null : reply.trim();
    }
    await Bun.sleep(POLL_MS);
  }
  await runtime.interrupt(session.id);
  throw new ConductorError("internal", "the agent took too long to answer");
}

function questionPrompt(text: string, snapshot: RunSnapshot): string {
  const options = { width: 96, height: 80, isColor: false, beat: 0 };
  const stateText = snapshot.ideas.length > 0 ? drawIdeas(snapshot, options).join("\n") : "Nothing is being built.";
  return [
    "You answer the owner of this project in a terminal chat. You may read the project. Change nothing.",
    `If the owner asks for something to be built, changed, fixed or removed, reply with the one word ${BUILD_WORD} and nothing else: Conductor then builds it.`,
    "Do not run tests, builds or other checks: nothing can be written here, so they fail even when the project is fine. Read the code instead, and never say that something fails because it failed here. Conductor ran the project's tests and its own rules before every merge, so what is merged passed them.",
    "Otherwise answer in plain words, in at most eight short lines, without headings or tables. If you do not know, say so.",
    `The work right now, as the owner sees it:\n${stateText}`,
    `The owner says:\n${text}`,
  ].join("\n\n");
}
