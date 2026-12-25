import type { ClientFrame, ServerFrame } from '../protocol.ts';

type Handlers = {
  onOpen: () => void;
  onClose: () => void;
  onFrame: (frame: ServerFrame) => void;
};

/** A WebSocket that reconnects with backoff. */
export function createSocket(url: string, handlers: Handlers) {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = 500;

  function open() {
    const socket = new WebSocket(url);
    ws = socket;
    // Events from a socket we have already replaced are ignored.
    socket.onopen = () => {
      if (socket !== ws) return;
      delay = 500;
      handlers.onOpen();
    };
    socket.onmessage = (event) => {
      if (socket === ws) handlers.onFrame(JSON.parse(String(event.data)));
    };
    socket.onclose = () => {
      if (socket !== ws) return;
      handlers.onClose();
      timer = setTimeout(open, delay);
      delay = Math.min(delay * 2, 3000);
    };
  }

  function close() {
    clearTimeout(timer);
    const old = ws;
    ws = null;
    old?.close();
  }

  return {
    open,
    close,
    /** For a dead socket, whose close event may take minutes to arrive. */
    reconnect() {
      close();
      handlers.onClose();
      open();
    },
    send(frame: ClientFrame) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
    },
  };
}
