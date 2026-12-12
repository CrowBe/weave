import { start } from '/app.js';

start(
  () => crypto.randomUUID(),
  (poll) => window.setTimeout(poll, 750),
);
