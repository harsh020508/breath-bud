//! Proves the audio-callback path is allocation free.
//!
//! This test binary has its own `#[global_allocator]` so allocations made by the
//! test harness (other tests live in `src/lib.rs`) cannot pollute the count.
//! The engine is created and warmed up first; only then is the counter reset and
//! a long run of `bb_ffi_process_frame` measured.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use breathbud_core::sim::{Reflector, Scene};
use breathbud_core::waveforms::chirp_frame;
use breathbud_core::FRAME_N;
use breathbud_ffi::{
    bb_ffi_create, bb_ffi_destroy, bb_ffi_process_frame, bb_ffi_set_imu_vibration,
    bb_ffi_set_passive_audio, BB_OK,
};

struct Counting;

static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        System.alloc_zeroed(layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

fn frames(count: usize) -> Vec<[f32; FRAME_N]> {
    let mut scene = Scene::new(FRAME_N, 48_000.0, 11);
    scene.noise = 0.0005;
    scene.add(Reflector::breathing(0.62, 0.55, 14.0, 0.012));
    let mut tx = [0.0f32; FRAME_N];
    chirp_frame(18_200.0, 20_500.0, 48_000.0, FRAME_N / 2, 0.35, &mut tx);
    let mut t = 0.0f32;
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let mut rx = [0.0f32; FRAME_N];
        scene.render(&tx, t, &mut rx);
        out.push(rx);
        t += scene.dt();
    }
    out
}

#[test]
fn process_frame_allocates_zero_bytes_after_warmup() {
    let frames = frames(400);
    let mut tx = [0.0f32; FRAME_N];

    let handle = bb_ffi_create(48_000, 0, 0, 18_200.0, 20_500.0, 15.0, 0);
    assert!(!handle.is_null());

    // Warm the engine: every FFT plan and scratch buffer is built in `create`,
    // but run a few frames anyway so any lazy one-time state is behind us.
    unsafe {
        for rx in frames.iter().take(8) {
            assert_eq!(bb_ffi_process_frame(handle, rx.as_ptr(), tx.as_mut_ptr()), BB_OK);
        }
        assert_eq!(
            bb_ffi_set_passive_audio(handle, 0.1, 0, 0.2, 0.3, 0.0, 0, 0, 0.0, 0, 0, 0.0, 0),
            BB_OK
        );
        assert_eq!(bb_ffi_set_imu_vibration(handle, 0.02), BB_OK);
    }

    ALLOCATIONS.store(0, Ordering::SeqCst);
    unsafe {
        for rx in frames.iter().skip(8) {
            let rc = bb_ffi_process_frame(handle, rx.as_ptr(), tx.as_mut_ptr());
            assert_eq!(rc, BB_OK);
        }
    }
    let allocated = ALLOCATIONS.load(Ordering::SeqCst);
    unsafe { bb_ffi_destroy(handle) };

    assert_eq!(
        allocated, 0,
        "the Oboe callback path allocated {allocated} times; it must be zero"
    );
}
