import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function repro(pi: ExtensionAPI) {
	pi.on("input", event => {
		const text = event.text.replace(/^\/repro(?=\s|$)/, "/skill:repro");
		if (text !== event.text) return { text };
	});
}
