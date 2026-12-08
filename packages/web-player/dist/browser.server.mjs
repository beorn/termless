import { createRequire } from "node:module";
import { t as createPlayerFactory } from "./player-BRikrce3.mjs";
// src/browser.server.ts
const createPlayer = createPlayerFactory(() => {
	return createRequire(import.meta.url)("@xterm/xterm").Terminal;
});
function createTermlessPlayer(element, source, options = {}) {
	return createPlayer(element, source, options);
}
export { createTermlessPlayer };

//# sourceMappingURL=browser.server.mjs.map