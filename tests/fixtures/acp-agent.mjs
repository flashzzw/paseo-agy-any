import { createInterface } from "node:readline";

const modelIds = (process.env.AGY_LLM_GATEWAY_MODELS ?? "").split(",").filter(Boolean);
let selectedModel = modelIds[0];
let sessionId = "fixture-session";
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const configOptions = () => [{
  id: "model", name: "Model", type: "select", category: "model", currentValue: selectedModel,
  options: modelIds.map((model) => ({ value: model, name: model })),
}];

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      return;
    case "session/new":
    case "session/load":
      sessionId = message.params.sessionId ?? sessionId;
      selectedModel = message.method === "session/load" ? "removed-model" : modelIds[0];
      send({ id: message.id, result: {
        sessionId, configOptions: configOptions(),
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
      } });
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } } });
      return;
    case "session/set_mode":
      send({ id: message.id, result: {} });
      return;
    case "session/set_config_option":
      if (!modelIds.includes(message.params.value)) {
        send({ id: message.id, error: { code: -32602, message: "Unknown fixture model" } });
        return;
      }
      selectedModel = message.params.value;
      send({ id: message.id, result: { configOptions: configOptions() } });
      return;
    case "session/prompt":
      send({ id: message.id, result: { stopReason: "end_turn" } });
      return;
    default:
      send({ id: message.id, error: { code: -32601, message: "Unsupported fixture method" } });
  }
});
