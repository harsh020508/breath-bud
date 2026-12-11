// Lock-free single-producer / single-consumer ring.
//
// One writer owns `head`, one reader owns `tail`; both use release/acquire so the
// payload writes are visible before the index advance. No mutex, no allocation,
// no JVM call: safe to use from the Oboe real-time thread. Capacity must be a
// power of two so the index wrap is a mask.
#ifndef BREATHBUD_SPSC_RING_H
#define BREATHBUD_SPSC_RING_H

#include <atomic>
#include <cstddef>
#include <cstring>

namespace breathbud {

template <typename T, size_t Capacity>
class SpscRing {
    static_assert(Capacity > 1, "ring needs room for at least one sample");
    static_assert((Capacity & (Capacity - 1)) == 0, "capacity must be a power of two");

public:
    SpscRing() = default;
    SpscRing(const SpscRing&) = delete;
    SpscRing& operator=(const SpscRing&) = delete;

    /** Producer only. Returns false when the ring is full (sample dropped). */
    bool push(const T& value) noexcept {
        const size_t head = head_.load(std::memory_order_relaxed);
        const size_t tail = tail_.load(std::memory_order_acquire);
        if (head - tail >= Capacity) return false;
        buffer_[head & kMask] = value;
        head_.store(head + 1, std::memory_order_release);
        return true;
    }

    /** Producer only. Copies what fits and returns the count written. */
    size_t pushAll(const T* src, size_t count) noexcept {
        size_t head = head_.load(std::memory_order_relaxed);
        const size_t tail = tail_.load(std::memory_order_acquire);
        size_t space = Capacity - (head - tail);
        const size_t n = count < space ? count : space;
        for (size_t i = 0; i < n; ++i) {
            buffer_[(head + i) & kMask] = src[i];
        }
        head_.store(head + n, std::memory_order_release);
        return n;
    }

    /** Consumer only. Returns false when empty. */
    bool pop(T& out) noexcept {
        const size_t tail = tail_.load(std::memory_order_relaxed);
        const size_t head = head_.load(std::memory_order_acquire);
        if (tail == head) return false;
        out = buffer_[tail & kMask];
        tail_.store(tail + 1, std::memory_order_release);
        return true;
    }

    /** Consumer only. Copies up to `count`, returns the number read. */
    size_t pop(T* dst, size_t count) noexcept {
        const size_t tail = tail_.load(std::memory_order_relaxed);
        const size_t head = head_.load(std::memory_order_acquire);
        const size_t available = head - tail;
        const size_t n = count < available ? count : available;
        for (size_t i = 0; i < n; ++i) {
            dst[i] = buffer_[(tail + i) & kMask];
        }
        tail_.store(tail + n, std::memory_order_release);
        return n;
    }

    /** Consumer only. Discards everything currently queued. */
    void clear() noexcept {
        const size_t head = head_.load(std::memory_order_acquire);
        tail_.store(head, std::memory_order_release);
    }

    size_t size() const noexcept {
        const size_t head = head_.load(std::memory_order_acquire);
        const size_t tail = tail_.load(std::memory_order_acquire);
        return head - tail;
    }

    static constexpr size_t capacity() noexcept { return Capacity; }

private:
    static constexpr size_t kMask = Capacity - 1;
    alignas(64) std::atomic<size_t> head_{0};
    alignas(64) std::atomic<size_t> tail_{0};
    alignas(64) T buffer_[Capacity]{};
};

/**
 * Single-writer / multi-reader snapshot of a fixed float block.
 *
 * The DSP callback publishes telemetry, the waterfall row and the waveform tail
 * once per frame. Kotlin polls them at ~25 Hz from a different thread. A seqlock
 * gives a consistent snapshot without a lock and without allocating, and the
 * reader simply keeps its previous copy if it ever loses the race.
 */
template <size_t N>
class SeqBlock {
public:
    SeqBlock() = default;
    SeqBlock(const SeqBlock&) = delete;
    SeqBlock& operator=(const SeqBlock&) = delete;

    /** Writer only (the audio callback). */
    void write(const float* src) noexcept {
        const uint32_t seq = seq_.load(std::memory_order_relaxed);
        seq_.store(seq + 1, std::memory_order_release);
        for (size_t i = 0; i < N; ++i) {
            uint32_t bits = 0;
            std::memcpy(&bits, &src[i], sizeof(uint32_t));
            data_[i].store(bits, std::memory_order_relaxed);
        }
        seq_.store(seq + 2, std::memory_order_release);
    }

    /** Any reader. Returns false when the snapshot could not be taken. */
    bool read(float* dst) const noexcept {
        for (int attempt = 0; attempt < 4; ++attempt) {
            const uint32_t before = seq_.load(std::memory_order_acquire);
            if ((before & 1u) != 0u) continue;
            for (size_t i = 0; i < N; ++i) {
                const uint32_t bits = data_[i].load(std::memory_order_relaxed);
                std::memcpy(&dst[i], &bits, sizeof(float));
            }
            std::atomic_thread_fence(std::memory_order_acquire);
            const uint32_t after = seq_.load(std::memory_order_acquire);
            if (before == after) return true;
        }
        return false;
    }

private:
    alignas(64) mutable std::atomic<uint32_t> seq_{0};
    alignas(64) std::atomic<uint32_t> data_[N]{};
};

}  // namespace breathbud

#endif  // BREATHBUD_SPSC_RING_H
