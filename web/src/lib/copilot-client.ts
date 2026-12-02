// Browser side of the copilot. The NEAR AI SDK verifies the Gateway and the model enclave's
// attestation, encrypts the chat to the attested model key, and decrypts the answer here. It talks
// to our same-origin proxy, which only adds the API key and never sees the plaintext. Every answer
// is accepted only with a receipt signed inside the model enclave (provider_tee).
import { COPILOT_MODEL } from "./copilot.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type CopilotStep = "sending" | "checking";

interface SdkClient {
  chat: { completions: { create(body: unknown): Promise<{ id: string; choices?: { message?: { content?: string | null } }[]; usage?: { total_tokens?: number } }> } };
  verifyResponse(id: string): Promise<{ signatureKind: string }>;
}

let clientPromise: Promise<SdkClient> | undefined;

function client(): Promise<SdkClient> {
  clientPromise ??= import("@nearai/inference-sdk").then(
    ({ InferenceClient }) => new InferenceClient({ baseUrl: `${window.location.origin}/api/near-ai/v1`, e2ee: true }) as unknown as SdkClient,
  );
  clientPromise.catch(() => (clientPromise = undefined));
  return clientPromise;
}

export async function askCopilot(messages: ChatMessage[], onStep?: (step: CopilotStep) => void): Promise<{ text: string; tokens?: number }> {
  onStep?.("sending");
  const c = await client();
  const completion = await c.chat.completions.create({ model: COPILOT_MODEL, messages, max_tokens: 1500, thinking_token_budget: 512 });
  onStep?.("checking");
  const receipt = await c.verifyResponse(completion.id);
  if (receipt.signatureKind !== "provider_tee") throw new Error(`The answer was signed by ${receipt.signatureKind}, not by the model enclave, so it was discarded`);
  return { text: completion.choices?.[0]?.message?.content ?? "", tokens: completion.usage?.total_tokens };
}
