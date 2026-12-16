/*
Copyright (C) 2026 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.
*/

export function waitForPresentation(predicate, timeoutMs, events = window) {
  return new Promise((resolve, reject) => {
    if (predicate()) {
      resolve(true);
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      events.removeEventListener("ems-schedule-rendered", check);
      events.removeEventListener("ems-presentation-changed", check);
    };
    const evaluate = (expired) => {
      try {
        const confirmed = Boolean(predicate());
        if (!confirmed && !expired) return;
        cleanup();
        resolve(confirmed);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const check = () => evaluate(false);
    events.addEventListener("ems-schedule-rendered", check);
    events.addEventListener("ems-presentation-changed", check);
    const timer = setTimeout(() => evaluate(true), timeoutMs);
  });
}
