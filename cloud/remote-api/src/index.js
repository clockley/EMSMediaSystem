export { RemoteSession } from './session-do.js';
import { handle } from './router.js';

export default {
  fetch: (req, env) => handle(req, env),
};
