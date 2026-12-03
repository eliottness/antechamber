import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Http } from "./http.js";
import { SSE } from "./sse.js";
import type { TodoUpdated } from "./todo-bridge.js";
import type { OCEvent } from "./types.js";

type SocketEvent = { id: number; directory: string; payload: OCEvent | TodoUpdated };

/** SSE and WebSocket share publication, but retain their distinct framing and replay cursors. */
export class EventHub {
  readonly sse: SSE;
  private readonly sockets = new Set<Duplex>();
  private readonly replay: SocketEvent[] = [];
  private sequence = 0;

  constructor(
    options: { defaultDirectory: string },
    hiddenFromV2: (id: string) => boolean,
    private readonly http: Http,
    private readonly origin: () => string,
  ) {
    this.sse = new SSE(options, hiddenFromV2);
  }

  subscribe(req: IncomingMessage, res: ServerResponse, directory?: string) {
    const last = req.headers["last-event-id"];
    this.sse.handleSSE(res, directory === undefined ? {} : { directory }, Array.isArray(last) ? last[0] : last);
  }

  dispose() {
    this.sse.close();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.replay.length = 0;
  }

  upgrade(req: IncomingMessage, socket: Duplex): void {
    const url = new URL(req.url ?? "/", this.origin());
    if (url.pathname !== "/api/global/event/ws") {
      this.rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    if (!this.http.allowsUpgrade(req)) {
      this.rejectUpgrade(socket, 403, "Forbidden");
      return;
    }
    const keyHeader = req.headers["sec-websocket-key"];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
    if (req.headers["sec-websocket-version"] !== "13" || typeof key !== "string") {
      this.rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.once("error", () => this.sockets.delete(socket));

    const cursor = Number(url.searchParams.get("lastEventId"));
    const replayReset = Number.isSafeInteger(cursor) && cursor >= 0 && cursor < this.sequence - this.replay.length;
    this.writeWebSocket(socket, { type: "ready", ...(replayReset ? { replayReset: true } : {}) });
    if (!Number.isSafeInteger(cursor) || cursor < 0) return;
    for (const event of this.replay) {
      if (event.id > cursor) this.writeWebSocketEvent(socket, event);
    }
  }

  private rejectUpgrade(socket: Duplex, status: number, message: string): void {
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  }

  broadcast(directory: string, payload: OCEvent | TodoUpdated): void {
    this.sse.broadcast(directory, payload);
    const event = { id: ++this.sequence, directory, payload };
    this.replay.push(event);
    if (this.replay.length > 1024) this.replay.shift();
    for (const socket of this.sockets) this.writeWebSocketEvent(socket, event);
  }

  private writeWebSocketEvent(socket: Duplex, event: SocketEvent): void {
    this.writeWebSocket(socket, {
      type: "event",
      eventId: String(event.id),
      directory: event.directory,
      scope: "global",
      payload: event.payload,
    });
  }

  private writeWebSocket(socket: Duplex, frame: Record<string, unknown>): void {
    if (socket.destroyed || !socket.writable) {
      this.sockets.delete(socket);
      return;
    }
    const payload = Buffer.from(JSON.stringify(frame));
    const header =
      payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : payload.length <= 0xffff
          ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff])
          : (() => {
              const value = Buffer.alloc(10);
              value[0] = 0x81;
              value[1] = 127;
              value.writeBigUInt64BE(BigInt(payload.length), 2);
              return value;
            })();
    socket.write(Buffer.concat([header, payload]));
  }
}
