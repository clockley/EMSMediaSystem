import { SignallingClient } from '@metered-ca/realtime';
import { Session } from './session.mjs';
import { validateInputs } from './protocol.mjs';
import './style.css';

const byId = (id) => document.getElementById(id);
const form = byId('connect-form');
const log = byId('log');
let session;

function report(message) {
  byId('status').textContent = message;
  const item = document.createElement('li');
  item.textContent = message;
  log.append(item);
  while (log.children.length > 100) log.firstElementChild.remove();
}

function state({ active, probe }) {
  byId('inputs').disabled = active;
  byId('connect').disabled = active;
  byId('stop').disabled = !active;
  byId('probe').disabled = !probe;
  if (!active) form.reset();
}

form.reset();
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (session && !session.closed) return;
  const inputs = {
    token: byId('token').value, self: byId('self').value,
    peer: byId('peer').value, room: byId('room').value,
    relay: byId('relay').checked,
  };
  byId('token').value = '';
  try { validateInputs(inputs); }
  catch (error) {
    inputs.token = '';
    report(error.message);
    return;
  }
  if (!globalThis.RTCPeerConnection || !globalThis.WebSocket || !globalThis.crypto?.getRandomValues) {
    inputs.token = '';
    report('Required WebRTC, WebSocket, or secure randomness API is unavailable.');
    return;
  }
  log.replaceChildren();
  report('Starting a new diagnostic run.');
  session = new Session({ SignallingClient, report, state });
  try { await session.start(inputs); }
  catch { session.stop('Session initialization failed.'); }
  finally { inputs.token = ''; }
});

byId('stop').addEventListener('click', () => session?.stop());
byId('probe').addEventListener('click', () => session?.runProbe());
window.addEventListener('pagehide', () => {
  session?.stop('Page hidden; session stopped.');
  form.reset();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    session?.stop('Page restored; start a fresh run.');
    form.reset();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') session?.alive();
});
