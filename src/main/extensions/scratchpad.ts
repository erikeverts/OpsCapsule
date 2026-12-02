import type { BuiltInExtensionDefinition } from "./host.js";
import {
  extensionPlatformSchema,
  EXTENSION_HOST_API_VERSION,
} from "../../shared/extensions.js";

export const scratchpadExtension: BuiltInExtensionDefinition = {
  manifest: {
    apiVersion: "opscapsule.dev/v1alpha1",
    kind: "Extension",
    metadata: {
      id: "dev.opscapsule.scratchpad",
      name: "Scratchpad",
      publisher: "OpsCapsule",
      version: "1.0.0",
      description:
        "Adds a private plain-text note to each target’s tabbed pane.",
    },
    compatibility: {
      hostApi: EXTENSION_HOST_API_VERSION,
      opscapsule: ">=0.4.0 <1.0.0",
      platforms: extensionPlatformSchema.options,
    },
    execution: { mode: "built-in" },
    contributes: {
      paneViews: [
        {
          id: "notes",
          label: "Scratchpad",
          scope: "target",
          presentation: "plain-text-note",
        },
      ],
    },
    permissions: { host: { privateState: ["target"] } },
  },
  targetServices: [],
};
