import { Terminal } from "@xterm/xterm";
import { t as createPlayerFactory } from "./player-BRikrce3.mjs";
// src/browser.ts
const createPlayer = createPlayerFactory(() => Terminal);
function createTermlessPlayer(element, source, options = {}) {
	return createPlayer(element, source, options);
}
export { createTermlessPlayer };

//# sourceMappingURL=browser.mjs.map