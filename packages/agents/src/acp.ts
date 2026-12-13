import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv } from "./proc";
import { RpcChild } from "./rpc";
import { fail, parseAnswer, violation, type Adapter, type ModelInfo, type Provider, type ProviderStatus, type RunEvent, type RunRequest, type RunResult } from "./types";

/**
 * An agent that speaks the Agent Client Protocol on stdio (https://agentclientprotocol.com). Antigravity's CLI does
 * (`agy acp`). Each run gets its own process: stopping a run is then a matter of killing its process group.
 *
 * ACP has no switch that removes an agent's tools, so the `text` profile is enforced from outside: the client
 * offers no file or terminal access, every permission request is refused, and a run that starts a tool is stopped.
 */

const SIGNED_OUT = /auth/i;

export class AcpAdapter implements Adapter {
  constructor(private options: { provider: Provider; label: string; command?: string | undefined; args: string[]; version: string; signIn: string }) {}

  async status(): Promise<ProviderStatus> {
    if (!this.options.command) return { available: false, reason: `The ${this.options.label} CLI is not installed for the daemon user.` };
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    const rpc = this.spawn(cwd);
    try {
      const info = await this.open(rpc, cwd);
      return { available: true, ...(info.version ? { version: info.version } : {}) };
    } catch (error) { return { available: false, reason: (error as Error).message }; }
    finally { await rpc.stop(); await rm(cwd, { recursive: true, force: true }).catch(() => {}); }
  }

  /** From the models a new session offers (ACP's session model list), when the agent reports them. */
  async models(): Promise<ModelInfo[]> {
    if (!this.options.command) return [];
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    const rpc = this.spawn(cwd);
    try {
      const { models, images } = await this.open(rpc, cwd);
      return (models?.availableModels ?? []).map(model => ({
        id: model.modelId, name: model.name, ...(model.description ? { description: model.description } : {}), efforts: [], images,
        ...(model.modelId === models?.currentModelId ? { default: true } : {}),
      }));
    } finally { await rpc.stop(); await rm(cwd, { recursive: true, force: true }).catch(() => {}); }
  }

  async run(request: RunRequest, emit: (event: RunEvent) => void, signal: AbortSignal): Promise<RunResult> {
    const { provider, label } = this.options;
    if (!this.options.command) throw fail("AGENT_UNAVAILABLE", `The ${label} CLI is not installed for the daemon user.`, `Install it, or set its path in the agents pebble's secrets.`);
    if (request.profile !== "text") throw fail("AGENT_PROFILE_UNSUPPORTED", `${label} cannot be limited to the "${request.profile}" profile.`, 'Use profile "text" with this provider, or another provider.');
    const cwd = await mkdtemp(join(tmpdir(), "bedrock-agent-"));
    const rpc = this.spawn(cwd);
    let text = "";
    let broke: Error | undefined;
    const cancel = () => void rpc.stop();
    try {
      const { sessionId, images } = await this.open(rpc, cwd);
      if (request.images?.length && !images) throw fail("AGENT_IMAGES_UNSUPPORTED", `${label} does not accept images.`, "Send the run without images, or use another provider.");
      rpc.handle({
        notify: (method, params) => {
          if (method !== "session/update" || params.sessionId !== sessionId) return;
          const update = params.update ?? {};
          if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") { text += update.content.text; emit({ type: "text", text: update.content.text }); }
          else if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text") emit({ type: "reasoning", text: update.content.text });
          else if (update.sessionUpdate === "tool_call") { broke ??= violation(provider, update.title ?? update.kind ?? "a tool"); cancel(); }
        },
        request: method => {
          if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
          broke ??= violation(provider, method); cancel();
          return {};
        },
      });
      if (signal.aborted) cancel(); else signal.addEventListener("abort", cancel, { once: true });
      if (request.model) await rpc.call("session/set_model", { sessionId, modelId: request.model });
      const prompt = request.schema ? `${request.prompt}\n\nReply with exactly one JSON value that matches this JSON Schema, and nothing else:\n${JSON.stringify(request.schema)}` : request.prompt;
      const { stopReason } = await rpc.call<{ stopReason: string }>("session/prompt", { sessionId, prompt: [...(request.images ?? []).map(image => ({ type: "image", data: image.data, mimeType: image.mime })), { type: "text", text: prompt }] }, request.timeoutMs + 5000);
      if (broke) throw broke;
      if (stopReason !== "end_turn") throw fail("AGENT_FAILED", `${label} stopped without finishing (${stopReason}).`, "Retry the run.");
      if (!text.trim()) throw fail("AGENT_FAILED", `${label} returned an empty answer.`, "Retry the run.");
      return { text, model: request.model ?? null, ...(request.schema ? { value: parseAnswer(text) } : {}) };
    } catch (error) {
      if (broke) throw broke;
      if (signal.aborted) throw fail("AGENT_CANCELLED", "The run was cancelled.", "Start it again if you still need the answer.");
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      await rpc.stop();
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  async stop() {}

  private spawn(cwd: string) {
    return new RpcChild(this.options.label, this.options.command!, this.options.args, { cwd, env: agentEnv() }, true);
  }

  private async open(rpc: RpcChild, cwd: string) {
    const { label, version, signIn } = this.options;
    try {
      const hello = await rpc.call<{ agentInfo?: { version?: string }; agentCapabilities?: { promptCapabilities?: { image?: boolean } } }>("initialize", {
        protocolVersion: 1, clientInfo: { name: "bedrock", title: "Bedrock", version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const session = await rpc.call<{ sessionId: string; models?: { currentModelId?: string; availableModels?: { modelId: string; name: string; description?: string | null }[] } }>("session/new", { cwd, mcpServers: [] });
      return { sessionId: session.sessionId, models: session.models, version: hello.agentInfo?.version, images: hello.agentCapabilities?.promptCapabilities?.image === true };
    } catch (error) {
      if (SIGNED_OUT.test((error as Error).message)) throw fail("AGENT_SIGNED_OUT", `${label} is not signed in on this host.`, signIn);
      throw fail("AGENT_UNAVAILABLE", `${label} could not start: ${(error as Error).message}`, "Check that the CLI runs for the daemon user.");
    }
  }
}
