import { randomUUID } from "node:crypto";

function reconstructWorkerError(message, code, name) {
  const err = new Error(typeof message === "string" && message.length > 0 ? message : "Worker request failed");
  if (typeof name === "string" && name.length > 0) {
    err.name = name;
  }
  if (typeof code === "string" && code.length > 0) {
    err.code = code;
  }
  return err;
}

/**
 * Resilient RPC client for `src/main-process/worker.mjs`.
 * Supports Electron `utilityProcess.fork` in production and an injectable
 * `spawnWorker` factory (such as `node:worker_threads`) in unit tests.
 */
export function createMainWorkerClient({
  utilityProcess = null,
  workerPath,
  serviceName = "EMS Project & Media Worker",
  getEnv = () => process.env,
  spawnWorker = null,
  onHostRequest = null,
} = {}) {
  let activeSession = null;
  let closePromise = null;
  let closed = false;

  function normalizeIncomingMessage(raw) {
    if (raw && typeof raw === "object" && ("id" in raw || raw.type === "host-request")) return raw;
    if (raw && typeof raw === "object" && raw.data && typeof raw.data === "object") {
      return raw.data;
    }
    return null;
  }

  function rejectSessionPending(session, reason) {
    const entries = [...session.pending.values()];
    session.pending.clear();
    for (const entry of entries) {
      entry.cleanupAbort?.();
      entry.reject(reason);
    }
  }

  function terminateSession(session) {
    if (session.terminated) return;
    session.terminated = true;
    try {
      const child = session.child;
      if (typeof child.kill === "function") child.kill();
      else child.terminate?.()?.catch?.(() => {});
    } catch {}
  }

  function ensureSession() {
    if (activeSession) return activeSession;
    if (closed || closePromise) {
      throw new Error("Main worker client is shutting down");
    }
    const instance =
      typeof spawnWorker === "function"
        ? spawnWorker({ workerPath, serviceName, env: getEnv() })
        : utilityProcess.fork(workerPath, [], {
            serviceName,
            env: getEnv(),
          });

    const session = {
      child: instance,
      pending: new Map(),
      closing: false,
    };

    const detachListeners = () => {
      instance.removeListener?.("message", handleMessage);
      instance.removeListener?.("error", handleError);
    };

    const handleMessage = (raw) => {
      const msg = normalizeIncomingMessage(raw);
      if (!msg) return;
      if (msg.type === "host-request" && msg.hostRequestId) {
        if (session.closing || session.terminated || session !== activeSession) return;
        const reply = (payload) => {
          if (session.closing || session.terminated) return;
          try {
            instance.postMessage({
              type: "host-response",
              hostRequestId: msg.hostRequestId,
              ...payload,
            });
          } catch (error) {
            handleError(error);
          }
        };
        if (typeof onHostRequest !== "function") {
          reply({ error: `Host request handler unavailable for ${msg.action}` });
          return;
        }
        Promise.resolve()
          .then(() => onHostRequest(msg.action, msg.payload))
          .then(
            (result) => reply({ result }),
            (err) =>
              reply({
                error: err?.message || String(err),
                errorCode: typeof err?.code === "string" ? err.code : undefined,
                errorName: typeof err?.name === "string" ? err.name : undefined,
              }),
          );
        return;
      }
      if (!msg.id) return;
      const entry = session.pending.get(msg.id);
      if (!entry) return;
      if (msg.type === "progress") {
        if (typeof entry.onProgress === "function") {
          entry.onProgress(msg.progress);
        }
        return;
      }
      session.pending.delete(msg.id);
      entry.cleanupAbort?.();
      if (Object.prototype.hasOwnProperty.call(msg, "error") && msg.error !== undefined) {
        entry.reject(reconstructWorkerError(msg.error, msg.errorCode, msg.errorName));
      } else {
        entry.resolve(msg.result);
      }
    };

    const handleExit = (code) => {
      detachListeners();
      if (activeSession === session) {
        activeSession = null;
      }
      if (session.pending.size > 0) {
        rejectSessionPending(
          session,
          new Error(
            session.closing
              ? "Main worker exited during shutdown"
              : `Main worker exited unexpectedly (code ${code ?? "unknown"})`,
          ),
        );
      }
    };

    const handleError = (err) => {
      if (activeSession === session) {
        activeSession = null;
      }
      instance.removeListener?.("message", handleMessage);
      rejectSessionPending(session, err instanceof Error ? err : new Error(String(err)));
      terminateSession(session);
    };

    instance.on("message", handleMessage);
    instance.once("exit", handleExit);
    instance.on?.("error", handleError);
    activeSession = session;
    try {
      instance.start?.();
    } catch (error) {
      handleError(error);
      throw error;
    }
    if (activeSession !== session) throw new Error("Main worker stopped during startup");
    return session;
  }

  function call(action, payload = {}, options = {}) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal || null;
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Task cancelled"));
        return;
      }
      let session;
      try {
        session = ensureSession();
      } catch (err) {
        reject(err);
        return;
      }
      const id = randomUUID();
      let cleanupAbort = null;
      if (signal && typeof signal.addEventListener === "function") {
        const onAbort = () => {
          if (!session.pending.delete(id)) return;
          cleanupAbort();
          reject(signal.reason instanceof Error ? signal.reason : new Error("Task cancelled"));
          try {
            session.child?.postMessage({ action: "cancel", payload: { id } });
          } catch {}
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      session.pending.set(id, {
        resolve,
        reject,
        onProgress: options?.onProgress,
        cleanupAbort,
      });
      try {
        session.child.postMessage({ id, action, payload });
      } catch (err) {
        session.pending.delete(id);
        cleanupAbort?.();
        reject(err);
      }
    });
  }

  function close({ permanent = false } = {}) {
    if (permanent) closed = true;
    if (closePromise) return closePromise;
    const session = activeSession;
    if (!session) return Promise.resolve();
    session.closing = true;
    activeSession = null;
    const active = session.child;
    closePromise = new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (session.pending.size > 0) {
          rejectSessionPending(session, new Error("Main worker closed"));
        }
        resolve();
      };
      const timer = setTimeout(() => {
        terminateSession(session);
        done();
      }, 500);
      timer.unref?.();
      active.once("exit", done);
      try {
        active.postMessage({ id: "__shutdown__", action: "shutdown", payload: {} });
      } catch {
        terminateSession(session);
        done();
      }
    }).finally(() => {
      closePromise = null;
    });
    return closePromise;
  }

  return {
    call,
    close,
    isRunning() {
      return activeSession !== null;
    },
  };
}
