const { z } = require("zod");
const MODEL = "gemini-3.1-flash-lite";
const endpoint =
  "https://generativelanguage.googleapis.com/v1beta/models/" +
  MODEL +
  ":generateContent";
const descriptions = {
  getTracking:
    "Where is the order or rider? Current status, arrival time or location.",
  explainDelay:
    "Why is delivery late, delayed or taking so long? Identify the current stage.",
};
const declarations = Object.entries(descriptions).map(
  ([name, description]) => ({
    name,
    description,
    parameters: {
      type: "OBJECT",
      properties: { scope: { type: "STRING", enum: ["current"] } },
      required: ["scope"],
    },
  }),
);
const callSchema = z
  .object({
    name: z.enum(["getTracking", "explainDelay"]),
    args: z.object({ scope: z.literal("current") }).strict(),
    id: z.string().optional(),
  })
  .strict();
let nextWindow = 0,
  used = 0,
  active = 0;
function reserve() {
  const now = Date.now();
  if (now >= nextWindow) {
    used = 0;
    nextWindow = now + 60000;
  }
  if (used >= 6 || active >= 2) return false;
  used++;
  return true;
}
async function selectTool(
  tokens,
  {
    request = fetch,
    timeout = 3500,
    key = process.env.GEMINI_API_KEY,
    admit = reserve,
  } = {},
) {
  if (!key || process.env.GEMINI_FREE_TIER_CONFIRMED !== "true")
    return { fallback: "disabled" };
  if (!admit()) return { fallback: "budget" };
  active++;
  try {
    const response = await request(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: {
          parts: [
            {
              text: "Choose exactly one read tool from the delivery query keywords. Use scope current. Prefer explainDelay for lateness. Never supply order facts.",
            },
          ],
        },
        contents: [{ role: "user", parts: [{ text: tokens.join(" ") }] }],
        tools: [{ functionDeclarations: declarations }],
        toolConfig: {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: Object.keys(descriptions),
          },
        },
        generationConfig: { candidateCount: 1, maxOutputTokens: 512 },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { fallback: "provider_http" };
    }
    const data = await response.json();
    const c = data?.candidates?.[0],
      parts = c?.content?.parts;
    if (
      data?.candidates?.length !== 1 ||
      c?.finishReason !== "STOP" ||
      !Array.isArray(parts) ||
      parts.length !== 1
    )
      return { fallback: "invalid_response" };
    const part = parts[0];
    if (
      !part ||
      Object.keys(part).some(
        (k) => !["functionCall", "thoughtSignature"].includes(k),
      )
    )
      return { fallback: "invalid_response" };
    const parsed = callSchema.safeParse(part.functionCall);
    return parsed.success
      ? { name: parsed.data.name }
      : { fallback: "invalid_call" };
  } catch (e) {
    return {
      fallback: ["TimeoutError", "AbortError"].includes(e?.name)
        ? "timeout"
        : "provider_error",
    };
  } finally {
    active--;
  }
}
module.exports = { selectTool, MODEL };
