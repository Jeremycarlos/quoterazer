import { handleCopilotChatRequest } from "../../../../lib/copilot-chat.ts";

export const runtime = "nodejs";
export const maxDuration = 30;

export function POST(request: Request) {
  return handleCopilotChatRequest(request);
}
