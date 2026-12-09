import { createAgent, registerTools } from "@ui-sdk/web/agent";

let activeBridge = null;

export function mountStudioAgent() {
  if (activeBridge) return activeBridge;
  const agent = createAgent();
  const unregister = registerTools(agent, {
    allow: (step) => {
      const ref = String(step.ref || "");
      return !/purg|exclu|remov|apag/i.test(ref);
    },
  });
  Object.assign(window, { studioAgent: agent });
  activeBridge = { agent, unregister };
  return activeBridge;
}
