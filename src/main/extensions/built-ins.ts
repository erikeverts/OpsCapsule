import { colimaBuiltInExtension } from "./colima.js";
import { gitIdentityExtension } from "./git-identity.js";
import { sshAgentExtension } from "./ssh-agent.js";
import { scratchpadExtension } from "./scratchpad.js";
import { BuiltInExtensionHost } from "./host.js";

/** There is intentionally no filesystem or package discovery in this slice. */
export function createBuiltInExtensionHost(): BuiltInExtensionHost {
  return new BuiltInExtensionHost([colimaBuiltInExtension(), scratchpadExtension, gitIdentityExtension, sshAgentExtension]);
}
