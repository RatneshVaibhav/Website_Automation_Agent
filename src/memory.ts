/**
 * memory.ts — short-term memory only (§8).
 *
 * The agent's memory is just the message history within a single run. There is
 * no long-term store and no database — the task is single-shot. The only thing
 * written to disk is the trace (observability), which is file I/O, not memory.
 *
 * Two economy measures, because we re-send the whole history every turn and
 * screenshots are expensive vision tokens:
 *   • keep the task message + the last K turns verbatim;
 *   • for older turns, DROP the screenshot image but keep its text trace.
 */

/** A provider-neutral message. brain.ts maps this onto the Gemini wire format. */
export interface AgentMessage {
  role: "user" | "model" | "tool";
  text?: string;
  image?: { base64: string; mimeType: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

export class Memory {
  private messages: AgentMessage[] = [];

  /** How many of the most recent messages keep their screenshot image. */
  constructor(private readonly imageWindow = 2) {}

  add(msg: AgentMessage): void {
    this.messages.push(msg);
  }

  /**
   * Return the history to send this turn. The first message (the task) is always
   * kept in full; for all but the last `imageWindow` messages we strip the image
   * to save vision tokens while preserving the text record of what was seen.
   */
  forPrompt(): AgentMessage[] {
    const n = this.messages.length;
    return this.messages.map((m, i) => {
      const isTask = i === 0;
      const isRecent = i >= n - this.imageWindow;
      if (m.image && !isTask && !isRecent) {
        const { image, ...rest } = m;
        return { ...rest, text: (m.text ? m.text + " " : "") + "[screenshot dropped to save tokens]" };
      }
      return m;
    });
  }

  /** Detect a stuck agent: the same tool + args called twice in a row (§6). */
  isRepeatOf(name: string, args: Record<string, unknown>): boolean {
    const lastCall = [...this.messages].reverse().find((m) => m.functionCall);
    if (!lastCall?.functionCall) return false;
    return (
      lastCall.functionCall.name === name &&
      JSON.stringify(lastCall.functionCall.args) === JSON.stringify(args)
    );
  }

  size(): number {
    return this.messages.length;
  }
}
