// JASSUB's worker for downloaded playback: the shim first, so the renderer's
// wasm comes from bytes the page posts rather than a fetch (see the shim).
import "./jassub-wasm-shim";
import "jassub/dist/worker/worker.js";
