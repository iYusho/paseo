import type { PluginServerContext } from "@iYusho/plugin/server";
import { createHermesProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createHermesProvider());
  return () => {};
}
