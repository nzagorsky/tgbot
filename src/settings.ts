export const defaults = {
  decisionModel: "z-ai/glm-5.3-flash",
  conversationModel: "z-ai/glm-5.3-flash",
  name: "Companion",
  personality: "Warm, concise, and easygoing.",
  systemPrompt:
    "Be a thoughtful participant in this conversation. Use plain text.",
  participation:
    "Say RESPOND for a direct question to you or when you can contribute something genuinely useful. Otherwise say SILENT. Err on the side of silence in groups.",
  cooldownSeconds: 300,
  contextMessages: 30,
  contextCharacters: 12000,
};

export type Settings = typeof defaults;

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error("Invalid setting");
  }
  if (value.includes(String.fromCharCode(0)))
    throw new Error("Invalid setting");
  return value.toWellFormed().trim();
}

function integer(value: unknown, min: number, max: number): number {
  const number =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < min ||
    number > max
  ) {
    throw new Error("Invalid setting");
  }
  return number;
}

export function parseSettings(values: Record<string, unknown>): Settings {
  const model = (value: unknown) => {
    const id = text(value, 150);
    if (!/^[\w.-]+\/[\w.:-]+$/.test(id)) throw new Error("Invalid model ID");
    return id;
  };
  return {
    decisionModel: model(values.decisionModel),
    conversationModel: model(values.conversationModel),
    name: text(values.name, 80),
    personality: text(values.personality, 2000),
    systemPrompt: text(values.systemPrompt, 4000),
    participation: text(values.participation, 2000),
    cooldownSeconds: integer(values.cooldownSeconds, 0, 86400),
    contextMessages: integer(values.contextMessages, 1, 200),
    contextCharacters: integer(values.contextCharacters, 512, 100000),
  };
}
