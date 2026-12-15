import { defaultWebSocketFactory } from "@iYusho/client/internal/daemon-client-websocket-transport";
import type { WebSocketFactory } from "@iYusho/client/internal/daemon-client-transport-types";

export function createAppWebSocketFactory(): WebSocketFactory {
  return defaultWebSocketFactory;
}
