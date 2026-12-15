import { createRequire } from "node:module";
import * as pluginSharedRuntime from "@iYusho/plugin";
import * as pluginProviderRuntime from "@iYusho/plugin/server/provider";
import * as pluginAcpRuntime from "@iYusho/plugin/server/acp";
import * as pluginUsageRuntime from "@iYusho/plugin/server/usage";
import * as pluginServerRuntime from "@iYusho/plugin/server";
import type { PluginServerContribution } from "@iYusho/plugin/server";
import * as zod from "zod";
import { isPluginClientOnlySdkSpecifier } from "./plugin-sdk-specifiers.js";

const nodeRequire = createRequire(import.meta.url);

function runtimeRequire(name: string): unknown {
  if (isPluginClientOnlySdkSpecifier(name)) {
    throw new Error(`${name} is available only in plugin client code`);
  }
  if (name === "@iYusho/plugin") return pluginSharedRuntime;
  if (name === "@iYusho/plugin/server") return pluginServerRuntime;
  if (name === "@iYusho/plugin/server/provider") return pluginProviderRuntime;
  if (name === "@iYusho/plugin/server/acp") return pluginAcpRuntime;
  if (name === "@iYusho/plugin/server/usage") return pluginUsageRuntime;
  if (name === "zod") return zod;
  if (name === "@iYusho/plugin/client/host")
    throw new Error(`${name} is private to the app host`);
  return nodeRequire(name);
}

export function evaluateBundle(bundle: string): PluginServerContribution {
  const evaluate: (source: string) => unknown = globalThis.eval;
  const factory = evaluate(bundle);
  if (typeof factory !== "function") throw new Error("Plugin server bundle is not executable");
  const exports = factory(runtimeRequire);
  const setup =
    exports !== null && typeof exports === "object" ? Reflect.get(exports, "default") : undefined;
  if (typeof setup !== "function") {
    throw new Error("Plugin server bundle must default export a function");
  }
  return setup as PluginServerContribution;
}
