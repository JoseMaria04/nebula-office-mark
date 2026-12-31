// Puente con el núcleo en Rust (crates/core) compilado a WebAssembly.
const enc = new TextEncoder(), dec = new TextDecoder();
let module, wasm;

const start = async () => { wasm = (await WebAssembly.instantiate(module, {})).exports; };

export async function init() {
  module = await WebAssembly.compile(await (await fetch("mark_core.wasm")).arrayBuffer());
  await start();
}

export function render(text) {
  try {
    const src = enc.encode(text);
    const inPtr = wasm.mark_alloc(src.length);
    new Uint8Array(wasm.memory.buffer, inPtr, src.length).set(src);
    const packed = BigInt.asUintN(64, wasm.mark_render(inPtr, src.length));
    wasm.mark_free(inPtr, src.length);
    const ptr = Number(packed >> 32n), len = Number(packed & 0xffffffffn);
    const json = dec.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
    wasm.mark_free(ptr, len);
    return JSON.parse(json);
  } catch (e) {
    // Un panic deja la instancia inservible: se arranca otra limpia.
    start();
    throw e;
  }
}
