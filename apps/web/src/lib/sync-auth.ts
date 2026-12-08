type AuthSocket = Pick<WebSocket, "readyState" | "send" | "close">;

/** Bind an asynchronous credential lookup to one provider connection attempt. */
export function createSyncAuthenticator(
  provider: { ws: AuthSocket | null },
  getToken: () => Promise<string>,
  editorInstanceId: string,
) {
  let generation = 0;
  let disposed = false;

  const onStatus = ({ status }: { status: string }) => {
    const attempt = ++generation;
    const socket = provider.ws;
    if (disposed || status !== "connected" || !socket) return;

    const isCurrent = () => !disposed && generation === attempt
      && provider.ws === socket && socket.readyState === WebSocket.OPEN;

    void (async () => {
      try {
        const token = await getToken();
        if (!isCurrent()) return;
        if (!token) {
          socket.close();
          return;
        }
        socket.send(JSON.stringify({ type: "auth", token, editorInstanceId }));
      } catch {
        // A failed refresh must not reject globally or affect a newer socket.
        // Closing lets y-websocket retry with a fresh lookup and its backoff.
        if (isCurrent()) socket.close();
      }
    })();
  };

  return {
    onStatus,
    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
