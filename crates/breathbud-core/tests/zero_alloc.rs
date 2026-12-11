//! The hot path must not allocate. One test function only: the counting allocator is
//! process wide, so a second test would race with it.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use breathbud_core::sim::{Reflector, Scene};
use breathbud_core::{BreathBudEngine, EngineConfig, FRAME_N};

struct Counting;

static ALLOCS: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::SeqCst);
        System.alloc(layout)
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::SeqCst);
        System.realloc(ptr, layout, new_size)
    }
}

#[global_allocator]
static GLOBAL: Counting = Counting;

#[test]
fn process_frame_never_allocates() {
    let mut scene = Scene::new(FRAME_N, 48000.0, 5);
    scene.add(Reflector::breathing(0.60, 0.5, 14.0, 0.008));
    scene.add(Reflector::breathing(1.10, 0.3, 20.0, 0.004));

    let mut eng = BreathBudEngine::new(EngineConfig::demo());

    let mut rx = [0.0f32; FRAME_N];
    let mut tx = [0.0f32; FRAME_N];
    let mut t = 0.0f32;

    // warm up outside the measured region so one-off page faults do not count
    for _ in 0..64 {
        scene.render(&tx, t, &mut rx);
        let _ = eng.process_frame(&rx, &mut tx);
        t += 0.021_333_334;
    }

    let before = ALLOCS.load(Ordering::SeqCst);
    for _ in 0..400 {
        scene.render(&tx, t, &mut rx);
        let _ = eng.process_frame(&rx, &mut tx);
        t += 0.021_333_334;
    }
    let after = ALLOCS.load(Ordering::SeqCst);

    assert_eq!(
        after - before,
        0,
        "process_frame allocated {} times in 400 frames",
        after - before
    );
}
