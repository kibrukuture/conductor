import { callTool } from "#src/app/mcp/call-tool.ts";
import { type McpTool, num, objectSchema } from "#src/app/mcp/schema.ts";

export const STATUS_TOOLS: McpTool[] = [
  {
    name: "conductor_status_card",
    description:
      "Start, stop or report the live status card for this Conductor. Start returns the local URL. Port 0 chooses a free port.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ["start", "stop", "status"], description: "start, stop or status" },
        port: num("Port to listen on. 0 or omitted chooses a free port."),
      },
      ["action"],
    ),
    handler: (c, a) => callTool(c, "conductor_status_card", a),
  },
];
