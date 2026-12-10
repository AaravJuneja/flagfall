// The server answers pings without waking the Durable Object.
export function connectRelay(path, { protocols, onMessage, onClose, onOpen, signal, reconnect = true }) {
  let socket;
  let timer;
  let heartbeat;
  let retry = 1_000;

  function connect() {
    const relay = new WebSocket(path, protocols);
    socket = relay;
    let awaitingPong = false;
    relay.addEventListener("open", () => {
      if (socket !== relay) return;
      retry = 1_000;
      onOpen?.();
      heartbeat = setInterval(() => {
        if (awaitingPong) relay.close();
        else if (relay.readyState === WebSocket.OPEN) {
          relay.send("ping");
          awaitingPong = true;
        }
      }, 25_000);
    });
    relay.addEventListener("message", ({ data }) => {
      if (socket !== relay) return;
      if (data === "pong") awaitingPong = false;
      else onMessage(JSON.parse(data));
    });
    relay.addEventListener("close", () => {
      if (socket !== relay) return;
      clearInterval(heartbeat);
      onClose();
      if (reconnect) {
        timer = setTimeout(connect, retry);
        retry = Math.min(retry * 2, 30_000);
      }
    });
  }

  function disconnect() {
    clearTimeout(timer);
    clearInterval(heartbeat);
    socket?.close();
    socket = null;
  }
  window.addEventListener("pagehide", disconnect, { signal });
  if (reconnect) window.addEventListener("pageshow", (event) => {
    if (event.persisted) connect();
  }, { signal });
  signal?.addEventListener("abort", disconnect, { once: true });
  if (!signal?.aborted) connect();

  return (value) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
  };
}
