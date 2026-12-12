import type { ChatMessage } from "#src/app/chat/chat-message.ts";
import { COMMANDS } from "#src/app/chat/menu-entry.ts";
import { CREATOR_TEXT } from "#src/app/creator-text.ts";
import { drawIdeas } from "#src/app/live/run-frame.ts";
import type { RunSnapshot } from "#src/app/live/run-snapshot.ts";
import type { Conductor } from "#src/engine/service.ts";
import { ConductorError, textOf, ulid } from "#src/shared/core.ts";

/** Other products share the name, so the agent would otherwise describe one of those. */
const SELF_TEXT = [
  `You speak as Conductor, and Conductor was created by ${CREATOR_TEXT}. When asked who made, built or owns Conductor, say that, with the GitHub page. It has nothing to do with conductor.build, Netflix Conductor or any other product or company of that name, so never mention or describe those.`,
  "Conductor runs in the terminal (`conduct` or `conductor`). It plans what the owner asks for, has a coding agent build it step by step, checks every step against its own strict rules and the project's tests, sends bad work back, and merges what is good.",
  `In this chat the owner can use ${COMMANDS.map(({ label, detail }) => `${label} (${detail})`).join(", ")}. \`conduct help\` lists everything.`,
].join(" ");

const ANSWER_LIMIT_MS = 5 * 60_000;
const POLL_MS = 300;
/** How much of the conversation the agent is shown, so "yes, do that" means something. */
const RECENT_MESSAGES = 10;
const MESSAGE_LIMIT = 600;

export type OwnerReply =
  | { readonly kind: "answer"; readonly text: string }
  /** `meaning` says in full what a message like "yes, do that" asks for. */
  | { readonly kind: "order"; readonly meaning: string | null };

/** Only a reply that starts with the build word is an order; every other reply is said to the owner. */
export function readReply(reply: string): OwnerReply {
  const text = reply.trim();
  const order = /^BUILD(?:\s*:\s*([\s\S]+))?$/.exec(text);
  return order ? { kind: "order", meaning: order[1]?.trim() || null } : { kind: "answer", text };
}

/**
 * Every message is read by the agent first. It may read the project but change
 * nothing, and it decides whether the owner asks something or wants work done.
 */
export async function answerOwner(
  conductor: Conductor,
  request: {
    readonly text: string;
    readonly files: readonly string[];
    readonly snapshot: RunSnapshot;
    readonly messages: readonly ChatMessage[];
  },
): Promise<OwnerReply> {
  const { runtime } = conductor;
  if (!runtime.createSession || !runtime.poll) throw new ConductorError("internal", "this agent cannot answer");
  const session = await runtime.createSession({ id: "chat", rootPath: conductor.workspaceRoot }, { title: "Question" });
  const runId = `ask_${ulid()}`;
  await runtime.sendPrompt(session.id, questionPrompt(request), {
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
      return readReply(reply);
    }
    await Bun.sleep(POLL_MS);
  }
  await runtime.interrupt(session.id);
  throw new ConductorError("internal", "the agent took too long to answer");
}

function questionPrompt({
  text,
  snapshot,
  messages,
}: {
  readonly text: string;
  readonly snapshot: RunSnapshot;
  readonly messages: readonly ChatMessage[];
}): string {
  const options = { width: 96, height: 80, isColor: false, beat: 0 };
  const stateText = snapshot.ideas.length > 0 ? drawIdeas(snapshot, options).join("\n") : "Nothing is being built.";
  return [
    "You answer the owner of this project in a terminal chat. You may read the project. Change nothing.",
    SELF_TEXT,
    "First decide what the owner wants. Judge the meaning, not the punctuation: people leave out question marks and make typing mistakes.",
    'Only when the owner clearly tells you to build, change, fix or remove something in the project, reply with the one word BUILD and nothing else: Conductor then builds it. When the message only makes sense together with the earlier conversation (like "yes, do that"), reply BUILD: followed by one or two sentences that say in full what to build.',
    "Asking what something is, asking you to look at, check, read, explain or review something, asking what is going on, and small talk are not orders: answer them. When you are not sure whether the owner wants something built, do not reply BUILD; ask in one short question.",
    "Do not run tests, builds or other checks: nothing can be written here, so they fail even when the project is fine. Read the code instead, and never say that something fails because it failed here. Conductor ran the project's tests and its own rules before every merge, so what is merged passed them.",
    "Otherwise answer in plain words, in at most eight short lines, without headings or tables. If you do not know, say so.",
    `The work right now, as the owner sees it:\n${stateText}`,
    ...(messages.length > 0 ? [`The conversation so far:\n${conversationText(messages)}`] : []),
    `The owner says now:\n${text}`,
  ].join("\n\n");
}

function conversationText(messages: readonly ChatMessage[]): string {
  return messages
    .slice(-RECENT_MESSAGES)
    .map(({ author, body }) => `${author === "owner" ? "Owner" : "You"}: ${body.slice(0, MESSAGE_LIMIT)}`)
    .join("\n");
}
