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
  // A failed worker may still be inside a filesystem mutation (theme index
  // rebuild, archive write). Its replacement starts only after it has
  // exited: first politely, then forcibly.
  retireGraceMs = 2000,
  retireForceMs = 2000,
} = {}) {
  let activeSession = null;
  let closePromise = null;
  let closed = false;
  let retiring = null;

  function delay(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }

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

  function forceKillSession(session) {
    const pid = session.child?.pid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }

  // Block new sessions until a failed one has exited, so two workers never
  // own the same on-disk state at once.
  function retireSession(session) {
    terminateSession(session);
    if (session.exited || session.retired) return;
    session.retired = true;
    const settled = (async () => {
      const exited = session.exitPromise.then(() => true);
      if (await Promise.race([exited, delay(retireGraceMs).then(() => false)])) return;
      forceKillSession(session);
      if (await Promise.race([exited, delay(retireForceMs).then(() => false)])) return;
      console.error("Main worker did not exit after a failure; starting a replacement anyway");
    })();
    const gate = settled.finally(() => {
      if (retiring === gate) retiring = null;
    });
    retiring = gate;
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
      exited: false,
    };
    let resolveExit;
    session.exitPromise = new Promise(resolve => { resolveExit = resolve; });

    const detachListeners = () => {
      instance.removeListener?.("message", handleMessage);
      instance.removeListener?.("error", handleError);
    };

    const handleMessage = (raw) => {
      const msg = normalizeIncomingMessage(raw);
      if (!msg) return;
      if (msg.type === "host-request" && msg.hostRequestId) {
        const isCurrent = () => session === activeSession && !session.closing && !session.terminated;
        if (!isCurrent()) return;
        const reply = (payload) => {
          if (!isCurrent()) return;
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
          .then(() => isCurrent() ? onHostRequest(msg.action, msg.payload) : undefined)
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
          const report = () => console.error("Main worker progress handler failed");
          try {
            Promise.resolve(entry.onProgress(msg.progress)).catch(report);
          } catch {
            report();
          }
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
      session.exited = true;
      resolveExit();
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
      retireSession(session);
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
    if (closed) return Promise.reject(new Error("Main worker client is shutting down"));
    // Requests made while a failed worker is still exiting wait in order.
    if (retiring) {
      const gate = retiring;
      const signal = options?.signal || null;
      if (!signal) return gate.then(() => call(action, payload, options));
      return new Promise((resolve, reject) => {
        const onAbort = () =>
          reject(signal.reason instanceof Error ? signal.reason : new Error("Task cancelled"));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        gate.then(() => {
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) call(action, payload, options).then(resolve, reject);
        });
      });
    }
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
    if (!session) return retiring ?? Promise.resolve();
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
        retireSession(session);
        done();
      }, 500);
      timer.unref?.();
      active.once("exit", done);
      try {
        active.postMessage({ id: "__shutdown__", action: "shutdown", payload: {} });
      } catch {
        retireSession(session);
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
