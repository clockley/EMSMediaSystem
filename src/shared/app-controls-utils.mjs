/*
Copyright (C) 2019-2024 Christian Lockley

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
*/
export class PIDController {
  constructor(video, callbacks = {}) {
    this.video = video;
    this.isActiveMediaWindow = callbacks.isActiveMediaWindow || (() => false);
    this.beginPidSeekSuppression =
      callbacks.beginPidSeekSuppression || (() => {});

    this.adaptiveCoefficients = {
      kP: {
        value: 0.5,
        minValue: 0.2,
        maxValue: 0.8,
        adjustmentRate: 0.005,
      },
      kI: {
        value: 0.05,
        minValue: 0.01,
        maxValue: 0.15,
        adjustmentRate: 0.0025,
      },
      kD: {
        value: 0.15,
        minValue: 0.08,
        maxValue: 0.25,
        adjustmentRate: 0.005,
      },
    };

    this.patterns = {
      STABLE: "stable",
      OSCILLATING: "oscillating",
      LAGGING: "lagging",
      SYSTEM_STRESS: "systemStress",
    };

    this.performancePatterns = {
      [this.patterns.STABLE]: {
        maxRate: 1.1,
        threshold: 0.033,
      },
      [this.patterns.OSCILLATING]: {
        maxRate: 1.05,
        threshold: 0.05,
      },
      [this.patterns.LAGGING]: {
        maxRate: 1.2,
        threshold: 0.066,
      },
      [this.patterns.SYSTEM_STRESS]: {
        maxRate: 1.05,
        threshold: 0.1,
      },
    };

    this.systemLag = 0;
    this.overshoots = 0;
    this.avgResponseTime = 0;
    this.currentPattern = this.patterns.STABLE;

    this.lastWallTime = null;
    this.maxTimeGap = 1000;

    this.synchronizationThreshold = 0.005;
    this.maxIntegralError = 0.5;
    this.hardSeekThreshold = 1;

    this.maxHistoryLength = 32;
    this.isFirstAdjustment = true;

    this.integral = 0;
    this.lastError = 0;
    this.lastTimeDifference = 0;
    this.lastUpdateTime = performance.now();

    this.timeArray = new Float64Array(this.maxHistoryLength);
    this.diffArray = new Float64Array(this.maxHistoryLength);
    this.responseArray = new Float64Array(this.maxHistoryLength);
    this.historyIndex = 0;
    this.historySize = 0;
    this.MASK = 31;
    this.metricsWindowLength = 10;

    this._rollingSum = 0;
    this._rollingSquareSum = 0;
    this._rollingTrend = 0;
  }

  updateSystemMetrics(timeDifference, timestamp) {
    this.timeArray[this.historyIndex] = timestamp;
    this.diffArray[this.historyIndex] = timeDifference;
    this.responseArray[this.historyIndex] =
      this.historySize > 0
        ? timestamp - this.timeArray[(this.historyIndex - 1) & this.MASK]
        : 0;

    this.historyIndex = (this.historyIndex + 1) & this.MASK;
    if (this.historySize < this.maxHistoryLength) this.historySize++;

    if (this.historySize < this.metricsWindowLength) return;

    // Recompute the small analysis window from the circular history. This is
    // deliberately O(10): it avoids mixing a 32-sample replacement index with
    // 10-sample divisors, which made the old rolling totals drift indefinitely.
    const firstIndex =
      (this.historyIndex - this.metricsWindowLength) & this.MASK;
    let responseTotalMs = 0;
    let overshoots = 0;
    let previous = this.diffArray[firstIndex];
    this._rollingSum = 0;
    this._rollingSquareSum = 0;
    for (let offset = 0; offset < this.metricsWindowLength; offset += 1) {
      const index = (firstIndex + offset) & this.MASK;
      const difference = this.diffArray[index];
      this._rollingSum += difference;
      this._rollingSquareSum += difference * difference;
      if (offset > 0) {
        responseTotalMs += Math.max(0, this.responseArray[index]);
        if (
          (previous < 0 && difference > 0) ||
          (previous > 0 && difference < 0)
        ) {
          overshoots += 1;
        }
      }
      previous = difference;
    }

    const latestIndex = (this.historyIndex - 1) & this.MASK;
    this._rollingTrend =
      (this.diffArray[latestIndex] - this.diffArray[firstIndex]) /
      (this.metricsWindowLength - 1);
    this.avgResponseTime =
      responseTotalMs / (this.metricsWindowLength - 1) / 1000;
    this.overshoots = overshoots;

    const mean = this._rollingSum / this.metricsWindowLength;
    const variance = Math.max(
      0,
      this._rollingSquareSum / this.metricsWindowLength - mean * mean,
    );
    this.currentPattern =
      this.systemLag > 100 || this.avgResponseTime > 0.2
        ? this.patterns.SYSTEM_STRESS
        : variance > 0.1 && this.overshoots > 3
          ? this.patterns.OSCILLATING
          : this._rollingTrend > 0.05 || this.avgResponseTime > 0.15
            ? this.patterns.LAGGING
            : this.patterns.STABLE;
  }

  calculateHistoricalAdjustment(timeDifference, deltaTime) {
    if (
      timeDifference !== timeDifference ||
      deltaTime !== deltaTime ||
      deltaTime <= 0
    ) {
      return 0;
    }
    this.integral += timeDifference * deltaTime;
    this.integral =
      this.integral < -this.maxIntegralError
        ? -this.maxIntegralError
        : this.integral > this.maxIntegralError
          ? this.maxIntegralError
          : this.integral;

    const derivative = (timeDifference - this.lastTimeDifference) / deltaTime;
    this.lastTimeDifference = timeDifference;

    return (
      this.adaptiveCoefficients.kP.value * timeDifference +
      this.adaptiveCoefficients.kI.value * this.integral +
      this.adaptiveCoefficients.kD.value * derivative
    );
  }

  adjustPlaybackRate(targetTime) {
    const now = performance.now();
    const wallNow = Date.now();
    if (!this.video || this.video.paused || this.video.seeking) {
      return;
    }

    if (this.isFirstAdjustment || this.lastWallTime === null) {
      this.lastWallTime = wallNow;
      this.lastUpdateTime = now;
      this.isFirstAdjustment = false;
      let timeDifference = targetTime - this.video.currentTime;
      if (Math.abs(timeDifference) > this.hardSeekThreshold) {
        this.beginPidSeekSuppression();
        this.video.playbackRate = 1.0;
        this.video.currentTime = targetTime;
        timeDifference = targetTime - this.video.currentTime;
      }
      this.updateSystemMetrics(timeDifference, wallNow);
      return timeDifference;
    }

    const wallTimeDelta = wallNow - this.lastWallTime;

    if (wallTimeDelta > this.maxTimeGap) {
      this.beginPidSeekSuppression();
      this.video.playbackRate = 1.0;
      this.video.currentTime = targetTime;
      this.lastUpdateTime = now;
      this.lastWallTime = wallNow;
      this.integral = 0;
      this.isFirstAdjustment = false;
      const timeDifference = targetTime - this.video.currentTime;
      this.lastTimeDifference = timeDifference;
      this.updateSystemMetrics(timeDifference, wallNow);
      return timeDifference;
    }

    const deltaTime = (now - this.lastUpdateTime) / 1000;
    this.lastUpdateTime = now;
    this.lastWallTime = wallNow;

    const timeDifference = targetTime - this.video.currentTime;
    const timeDifferenceAbs =
      timeDifference < 0 ? -timeDifference : timeDifference;

    this.updateSystemMetrics(timeDifference, wallNow);

    const finalAdjustment = this.calculateHistoricalAdjustment(
      timeDifference,
      deltaTime,
    );

    if (timeDifferenceAbs > this.hardSeekThreshold) {
      // A large offset is a discontinuity (most commonly a saved cue start or
      // a newly loaded clip), not clock drift. Playing the operator preview at
      // up to 2x made it visibly race from zero toward the audience output and
      // could leave that rate behind across a source swap. Land on the correct
      // frame immediately and reserve rate adjustment for sub-second drift.
      this.beginPidSeekSuppression();
      this.video.playbackRate = 1.0;
      this.video.currentTime = targetTime;
      return timeDifference;
    }

    const maxRate = this.performancePatterns[this.currentPattern].maxRate;
    const minRate = 2 - maxRate;
    let playbackRate = 1.0 + finalAdjustment;

    playbackRate =
      playbackRate < minRate
        ? minRate
        : playbackRate > maxRate
          ? maxRate
          : playbackRate;

    if (timeDifferenceAbs <= this.synchronizationThreshold) {
      playbackRate = 1.0;
      this.integral = 0;
    }

    if (Number.isFinite(playbackRate)) {
      this.video.playbackRate = playbackRate;
    }

    return timeDifference;
  }

  reset() {
    if (!this.isActiveMediaWindow()) {
      return;
    }
    this.lastError = 0;
    this.integral = 0;
    this.lastTimeDifference = 0;
    this.lastUpdateTime = performance.now();
    this.isFirstAdjustment = true;
    this.lastWallTime = null;

    // A reset denotes a seek or source transition. Never carry a temporary
    // synchronization rate into the next clip.
    if (this.video && Number.isFinite(this.video.playbackRate)) {
      this.video.playbackRate = 1.0;
    }

    this.historyIndex = 0;
    this.historySize = 0;
    this.timeArray.fill(0);
    this.diffArray.fill(0);
    this.responseArray.fill(0);
    this._rollingSum = 0;
    this._rollingSquareSum = 0;
    this._rollingTrend = 0;

    this.systemLag = 0;
    this.overshoots = 0;
    this.avgResponseTime = 0;
    this.currentPattern = this.patterns.STABLE;

    this.adaptiveCoefficients = {
      kP: {
        value: 0.6,
        minValue: 0.3,
        maxValue: 0.9,
        adjustmentRate: 0.01,
      },
      kI: {
        value: 0.08,
        minValue: 0.02,
        maxValue: 0.2,
        adjustmentRate: 0.005,
      },
      kD: {
        value: 0.12,
        minValue: 0.05,
        maxValue: 0.2,
        adjustmentRate: 0.01,
      },
    };
  }
}

export function getHostnameOrBasename(input) {
  const protocolMatch = input.match(/^(\w+):\/\//);

  if (protocolMatch) {
    const protocolEnd = protocolMatch[0].length;
    const remainingPart = input.slice(protocolEnd);
    const firstSlashIndex = remainingPart.indexOf("/");

    return firstSlashIndex === -1
      ? remainingPart
      : remainingPart.slice(0, firstSlashIndex);
  }

  const lastForwardSlash = input.lastIndexOf("/");
  const lastBackSlash = input.lastIndexOf("\\");
  const lastSeparator = Math.max(lastForwardSlash, lastBackSlash);
  return lastSeparator === -1 ? input : input.slice(lastSeparator + 1);
}

export function formatTime(seconds) {
  if (isNaN(seconds) || seconds < 0) {
    return "0:00";
  }
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

const TRANSPORT_TIME_DIGITS = Array.from({ length: 10 }, (_, digit) => String(digit));
const transportTimeStateByEl = new WeakMap();

/**
 * Build M:SS display from cached digit strings (minutes text + ":" + two
 * second digits). Minutes use textContent only when the minute value
 * changes; seconds use fixed single-character strings from TRANSPORT_TIME_DIGITS.
 */
export function bindTransportTimeDisplay(displayEl) {
  if (!displayEl) {
    return null;
  }
  const existing = transportTimeStateByEl.get(displayEl);
  if (existing) {
    return existing;
  }

  displayEl.textContent = "";
  const minEl = document.createElement("span");
  minEl.className = "transport-time-min";
  const colon = document.createTextNode(":");
  const secTensEl = document.createElement("span");
  secTensEl.className = "transport-time-sec-digit";
  const secOnesEl = document.createElement("span");
  secOnesEl.className = "transport-time-sec-digit";
  displayEl.appendChild(minEl);
  displayEl.appendChild(colon);
  displayEl.appendChild(secTensEl);
  displayEl.appendChild(secOnesEl);

  const state = {
    minEl,
    secTensEl,
    secOnesEl,
    lastMinute: -1,
    lastSecTens: -1,
    lastSecOnes: -1,
  };
  transportTimeStateByEl.set(displayEl, state);
  paintTransportTimeDisplay(displayEl, 0, state);
  return state;
}

export function paintTransportTimeDisplay(displayEl, seconds, state = null) {
  if (!displayEl) {
    return;
  }
  const st =
    state ?? transportTimeStateByEl.get(displayEl) ?? bindTransportTimeDisplay(displayEl);
  if (!st) {
    return;
  }

  let safeSeconds = seconds;
  if (!Number.isFinite(safeSeconds) || safeSeconds < 0) {
    safeSeconds = 0;
  }

  const totalSec = Math.floor(safeSeconds);
  const minutes = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  const tens = Math.floor(sec / 10);
  const ones = sec % 10;

  if (st.lastMinute !== minutes) {
    st.minEl.textContent = String(minutes);
    st.lastMinute = minutes;
  }
  if (st.lastSecTens !== tens) {
    st.secTensEl.textContent = TRANSPORT_TIME_DIGITS[tens];
    st.lastSecTens = tens;
  }
  if (st.lastSecOnes !== ones) {
    st.secOnesEl.textContent = TRANSPORT_TIME_DIGITS[ones];
    st.lastSecOnes = ones;
  }
}
