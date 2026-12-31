//! Interfaz mínima con WebAssembly: memoria lineal y JSON, sin wasm-bindgen.
#![cfg(target_arch = "wasm32")]

use std::alloc::{alloc, dealloc, Layout};

#[no_mangle]
pub extern "C" fn mark_alloc(len: usize) -> *mut u8 {
    // SAFETY: el tamaño nunca es cero.
    unsafe { alloc(Layout::array::<u8>(len.max(1)).unwrap()) }
}

/// # Safety
/// `ptr` y `len` deben venir de `mark_alloc` o de `mark_render`.
#[no_mangle]
pub unsafe extern "C" fn mark_free(ptr: *mut u8, len: usize) {
    dealloc(ptr, Layout::array::<u8>(len.max(1)).unwrap());
}

/// Devuelve `(puntero << 32) | longitud` de un JSON que hay que liberar.
///
/// # Safety
/// `ptr` debe apuntar a `len` bytes de UTF-8 válido.
#[no_mangle]
pub unsafe extern "C" fn mark_render(ptr: *const u8, len: usize) -> u64 {
    let src = std::str::from_utf8_unchecked(std::slice::from_raw_parts(ptr, len));
    let json = serde_json::to_vec(&crate::render(src)).unwrap().into_boxed_slice();
    let len = json.len();
    let ptr = Box::into_raw(json) as *mut u8;
    ((ptr as u64) << 32) | len as u64
}
