// Lets one-off scripts import src/lib without --conditions=react-server.
// "server-only" throws outside a React Server build; here it is a no-op.
const path = require.resolve("server-only");
require.cache[path] = { id: path, filename: path, loaded: true, exports: {}, children: [], paths: [] };
