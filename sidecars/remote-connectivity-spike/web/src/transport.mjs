import { bytes, LIMITS, requireValid } from './protocol.mjs';

// Accept only the SDK's canonical JWT handshake, without URL normalization
// admitting alternate endpoints, userinfo, fragments, or extra query fields.
export function guardedSocket(url, { create, frameLimit, fail }) {
  const match = typeof url === 'string' && /^wss:\/\/rms\.metered\.ca\/v1\?token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(url);
  requireValid(match && match[0] === url && match[1].length <= LIMITS.message,
    'Invalid signaling endpoint or JWT query.');
  const socket = create(url);
  const listeners = new Map();
  return {
    get readyState() { return socket.readyState; },
    send(data) {
      if (typeof data !== 'string' || bytes(data) > Math.min(frameLimit(), LIMITS.frame) ||
          socket.bufferedAmount + bytes(data) > LIMITS.frame) {
        fail('Outgoing signaling frame or buffer limit exceeded.');
        throw new Error('Outgoing signaling limit exceeded.');
      }
      socket.send(data);
    },
    close(code, reason) { socket.close(code, reason); },
    addEventListener(type, listener) {
      const guarded = (event) => {
        if (type === 'error') {
          fail('WebSocket transport failed.');
          socket.close();
          return;
        }
        if (type === 'message' && (typeof event.data !== 'string' || bytes(event.data) > LIMITS.frame)) {
          fail('Invalid or oversized incoming signaling frame.');
          socket.close();
          return;
        }
        listener(event);
      };
      if (!listeners.has(type)) listeners.set(type, new Map());
      listeners.get(type).set(listener, guarded);
      socket.addEventListener(type, guarded);
    },
    removeEventListener(type, listener) {
      const guarded = listeners.get(type)?.get(listener);
      if (guarded) socket.removeEventListener(type, guarded);
      listeners.get(type)?.delete(listener);
    },
  };
}
