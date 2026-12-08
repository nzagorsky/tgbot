import { jsonRequest, record } from "./http.ts";

export const tools = [
  [
    "web_search",
    "Search the web for public information. Use a public search query without private conversation details.",
    "query",
  ],
  [
    "calculator",
    "Evaluate arithmetic with decimal numbers, +, -, *, / and parentheses.",
    "expression",
  ],
  [
    "current_time",
    "Get the current date and time for an IANA timezone (for example America/New_York).",
    "timezone",
  ],
].map(([name, description, argument]) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: {
      type: "object",
      properties: { [String(argument)]: { type: "string" } },
      required: [argument],
      additionalProperties: false,
    },
  },
}));

export function calculator(input: string): number {
  if (!input || input.length > 200) throw new Error("Invalid expression");
  const tokens = input.match(/(?:\d+(?:\.\d*)?|\.\d+)|[^\s]/g) ?? [];
  let index = 0;
  function factor(): number {
    const token = tokens[index++];
    if (token === "+") return factor();
    if (token === "-") return -factor();
    if (token === "(") {
      const value = sum();
      if (tokens[index++] !== ")") throw new Error("Unclosed parenthesis");
      return value;
    }
    if (!token || !/^\d|^\.\d/.test(token)) throw new Error("Expected number");
    return Number(token);
  }
  function product(): number {
    let value = factor();
    while (tokens[index] === "*" || tokens[index] === "/") {
      const operation = tokens[index++];
      value = operation === "*" ? value * factor() : value / factor();
      if (!Number.isFinite(value)) throw new Error("Result is not finite");
    }
    return value;
  }
  function sum(): number {
    let value = product();
    while (tokens[index] === "+" || tokens[index] === "-") {
      const operation = tokens[index++];
      value = operation === "+" ? value + product() : value - product();
    }
    return value;
  }
  const result = sum();
  if (index !== tokens.length || !Number.isFinite(result))
    throw new Error("Invalid expression");
  return result;
}

function argument(values: Record<string, unknown>, key: string, limit: number) {
  const value = values[key];
  if (
    Object.keys(values).length !== 1 ||
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit
  ) {
    throw new Error("Invalid tool argument");
  }
  return value.trim();
}

export function webSearchQuery(values: Record<string, unknown>): string {
  const query = argument(values, "query", 400);
  if (/[\r\n\0]/.test(query)) throw new Error("Invalid search query");
  return query;
}

export async function toolResult(
  name: string,
  raw: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  search?: { endpoint: URL; query: string },
): Promise<string> {
  try {
    if (raw.length > 2048) throw new Error("Arguments too large");
    const args = record(JSON.parse(raw));
    switch (name) {
      case "calculator":
        return String(calculator(argument(args, "expression", 200)));
      case "current_time": {
        const timezone = argument(args, "timezone", 80);
        // Intl accepts numeric offsets too. Require IANA-style names.
        if (!/^[a-z][a-z0-9_+/-]*$/i.test(timezone))
          throw new Error("Invalid timezone");
        const now = new Date();
        const local = new Intl.DateTimeFormat("en-GB", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
        return JSON.stringify({ timezone, local, utc: now.toISOString() });
      }
      case "web_search": {
        const query = webSearchQuery(args);
        if (!search || query !== search.query)
          return '{"error":"Search requires an approved public query"}';
        const url = new URL(search.endpoint);
        url.searchParams.set("q", query);
        url.searchParams.set("format", "json");
        const response = record(
          await jsonRequest(fetcher, url, {}, 8000, signal),
        );
        if (!Array.isArray(response.results))
          throw new Error("Invalid search response");
        return JSON.stringify(
          response.results.slice(0, 5).map((result) => {
            const value = record(result);
            const field = (key: string, limit: number) =>
              typeof value[key] === "string" ? value[key].slice(0, limit) : "";
            return {
              title: field("title", 200),
              url: field("url", 500),
              snippet: field("content", 600),
            };
          }),
        );
      }
      default:
        return '{"error":"Unknown tool"}';
    }
  } catch {
    return '{"error":"Tool failed or arguments were invalid"}';
  }
}
