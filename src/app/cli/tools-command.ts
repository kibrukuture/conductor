import { openCodeSources, ownerToolbox } from "#src/app/owner-tools.ts";
import { readSourceText } from "#src/runtime/toolbox/source-text.ts";
import { sourceTitle } from "#src/runtime/toolbox/tool-source.ts";
import type { SourceView, Toolbox } from "#src/runtime/toolbox/toolbox.ts";
import { ConductorError } from "#src/shared/core.ts";

/** `conductor tools`: the owner's connected services, without the chat. */
export async function handleToolsCommand(args: readonly string[], out: (text: string) => void): Promise<number> {
  const toolbox = ownerToolbox();
  try {
    const [action = "list", ...rest] = args;
    const changedNames = await runAction(toolbox, action, rest);
    const views = toolbox.list();
    const shownViews = changedNames ? views.filter(({ name }) => changedNames.includes(name)) : views;
    for (const view of shownViews) out(viewLine(view));
    if (views.length === 0) out("No tools are connected yet. `conduct tools copy` takes over the ones from OpenCode.");
    return shownViews.some(({ isOn, state }) => isOn && state === "failed") ? 1 : 0;
  } finally {
    await toolbox.close();
  }
}

/** The services it was about, or null for all. */
async function runAction(toolbox: Toolbox, action: string, args: readonly string[]): Promise<readonly string[] | null> {
  switch (action) {
    case "list":
      return null;
    case "copy": {
      const sources = await openCodeSources(process.env);
      await toolbox.add(sources);
      return sources.map(({ name }) => name);
    }
    case "add": {
      const text = args.length > 0 || process.stdin.isTTY ? shellText(args) : await Bun.stdin.text();
      const sources = readSourceText(text, process.env);
      await toolbox.add(sources);
      return sources.map(({ name }) => name);
    }
    case "check": {
      const names = args.length > 0 ? args : toolbox.list().flatMap(({ name, isOn }) => (isOn ? [name] : []));
      await toolbox.refresh(names);
      return names;
    }
    case "sign-in":
    case "on":
    case "off":
    case "remove": {
      const name = knownName(toolbox, args[0]);
      if (action === "sign-in") await toolbox.signIn(name);
      else if (action === "remove") await toolbox.remove(name);
      else toolbox.setOn(name, action === "on");
      return [name];
    }
    default:
      throw new ConductorError("invalid_input", `there is no \`conduct tools ${action}\`; \`conduct help\` lists them`);
  }
}

function knownName(toolbox: Toolbox, name: string | undefined): string {
  const names = toolbox.list().map((view) => view.name);
  if (name !== undefined && names.includes(name)) return name;
  throw new ConductorError("invalid_input", `say which one: ${names.join(", ")}`);
}

/** The shell took the quotes away; a word with a space in it gets them back. */
function shellText(args: readonly string[]): string {
  if (args.length === 1) return args[0] ?? "";
  return args.map((word) => (/[\s"'\\]/.test(word) ? `'${word.replaceAll("'", "'\\''")}'` : word)).join(" ");
}

function viewLine({ name, place, isOn, state, detail, tools }: SourceView): string {
  const stateText = {
    ready: `${tools.length} tools`,
    "sign-in": `needs your sign-in: conduct tools sign-in ${name}`,
    failed: `does not answer: ${detail}`,
  }[state];
  return `${isOn ? "●" : "○"} ${sourceTitle(name).padEnd(18)} ${(isOn ? stateText : "off").padEnd(12)}  ${place}`;
}
