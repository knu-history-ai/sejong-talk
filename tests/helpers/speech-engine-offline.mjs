// Replace only the engine metadata GET. JWT validation and WebSocket sessions
// still use the installed SDK; no external service or real API key is involved.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { SpeechEngineClientWrapper } = require("@elevenlabs/elevenlabs-js/wrapper/speech-engine/SpeechEngineClientWrapper.js");
const { SpeechEngineResource } = require("@elevenlabs/elevenlabs-js/wrapper/speech-engine/SpeechEngineResource.js");
SpeechEngineClientWrapper.prototype.get = async function (id) {
  if (id !== "seng_test" || this._options.apiKey !== "sk_fake_for_tests_only") throw new Error("test fixture only");
  return new SpeechEngineResource(id, this._options);
};
