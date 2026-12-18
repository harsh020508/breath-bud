// Google Oboe full-duplex engine for Stage 6.
//
// The Rust crate `breathbud-ffi` owns every DSP decision. This class only moves
// samples: two Oboe streams (input + output) at 48 kHz (fallback 44.1 kHz) mono
// float, a 1024-sample frame assembler, a lock-free transmit ring, a 16 kHz
// passive ring, and the seqlock snapshots Kotlin polls. The audio callback
// performs no allocation, no file or socket I/O, no blocking locks, no logging
// and no JNI.
//
// OEM quirk (PRD 7.2, Oboe issue #1006): some Samsung/Xiaomi/Motorola HALs
// return all-zero frames for InputPreset::Unprocessed. `silentFrames()` counts
// consecutive sub-1e-6 RMS frames; NativeAudioBridge's input-preset controller
// calls reopenInput(1) after 25 of them, which tears the input stream down and
// reopens it with VoiceRecognition (then Generic).
#ifndef BREATHBUD_OBOE_ENGINE_H
#define BREATHBUD_OBOE_ENGINE_H

#include <oboe/Oboe.h>

#include <atomic>
#include <cstdint>
#include <memory>

#include "breathbud_ffi.h"
#include "spsc_ring.h"

namespace breathbud {

constexpr int32_t kFrameN = 1024;
constexpr int32_t kTelemetryLen = 40;
constexpr int32_t kWaterfallBins = 512;
constexpr int32_t kWaveformLen = 256;
constexpr int32_t kPassiveRate = 16000;
constexpr int32_t kPassiveCapacity = 32768;  // 2.048 s at 16 kHz, RAM only
constexpr int32_t kTxCapacity = 8192;

/** InputPreset ladder used by the OEM silence fallback. */
enum InputPresetIndex : int32_t {
    kPresetUnprocessed = 0,
    kPresetVoiceRecognition = 1,
    kPresetGeneric = 2,
    kPresetFailed = 3,
};

class OboeEngine : public oboe::AudioStreamDataCallback,
                   public oboe::AudioStreamErrorCallback {
public:
    OboeEngine() = default;
    ~OboeEngine() override;

    OboeEngine(const OboeEngine&) = delete;
    OboeEngine& operator=(const OboeEngine&) = delete;

    /**
     * Open both Oboe streams first to discover the actual hardware sample rate,
     * then create the Rust engine at that exact rate. `mode` is 0 = LuckyChirp,
     * 1 = WhiteNoise; `age` is 0 = Adult, 1 = Child, 2 = Infant. Passing
     * `apnea_threshold_sec <= 12` selects the Rust demo ladder.
     */
    bool start(int32_t mode,
               int32_t age,
               float f_low_hz,
               float f_high_hz,
               float apnea_threshold_sec,
               bool cpap_mode);

    /**
     * Swap the active DSP band on the running Oboe stream without closing or
     * reopening audio hardware (lock-free handoff to the audio thread).
     */
    bool reconfigureBand(int32_t mode, float f_low_hz, float f_high_hz);

    /** Stop both streams and release the Rust handle. Idempotent. */
    void stop();

    bool isRunning() const { return running_.load(std::memory_order_acquire); }

    /** Scalar Stage 4 passive hop. Never receives samples. */
    void setPassiveAudio(float gasp_prob,
                         bool gasp_event,
                         float snore_prob,
                         float wheeze_prob,
                         float cough_prob,
                         bool cough_event,
                         bool speech_music_gate,
                         float snore_dropout_s,
                         bool recovery_gasp,
                         bool cpap_leak,
                         float hear_verified_wheeze,
                         bool has_hear_verified_wheeze);

    void setImuVibration(float linear_accel_rms);
    void acknowledgeOk();

    /** Copy the latest seqlock snapshot. Returns floats written. */
    uint32_t copyTelemetry(float* dst, uint32_t capacity) const;
    uint32_t copyWaterfall(float* dst, uint32_t capacity) const;
    uint32_t copyWaveform(float* dst, uint32_t capacity) const;

    /** Drain bitmask of accumulated non-NONE SentinelEvent ordinals since last poll. */
    uint32_t takePendingEvents() {
        return pendingEvents_.exchange(0, std::memory_order_acq_rel);
    }

    /** Pop up to `count` 16 kHz passive samples. Returns the count read. */
    uint32_t readPassive(float* dst, uint32_t count);
    uint32_t passiveDropped() const { return passiveDropped_.load(std::memory_order_relaxed); }

    /** Consecutive all-zero input frames; the caller resets after a reopen. */
    int32_t silentFrames() const { return silentFrames_.load(std::memory_order_relaxed); }
    void resetSilentFrames() { silentFrames_.store(0, std::memory_order_relaxed); }

    /** Latest raw RX frame RMS for Tier 1 vocal-energy auto-cancel. */
    float rxRms() const { return lastRxRms_.load(std::memory_order_relaxed); }

    /** Reopen the input stream with kPresetUnprocessed/VoiceRecognition/Generic. */
    int32_t reopenInput(int32_t preset_index);

    int32_t inputPreset() const { return presetIndex_.load(std::memory_order_relaxed); }
    int32_t sampleRate() const { return sampleRate_.load(std::memory_order_relaxed); }
    int32_t underruns() const { return underruns_.load(std::memory_order_relaxed); }
    bool streamFault() const { return streamFault_.load(std::memory_order_relaxed); }
    void clearStreamFault() { streamFault_.store(false, std::memory_order_relaxed); }
    double framesProcessed() const { return framesProcessed_.load(std::memory_order_relaxed); }

    // Oboe callbacks. Public because Oboe calls through the base interfaces.
    oboe::DataCallbackResult onAudioReady(oboe::AudioStream* stream,
                                         void* audioData,
                                         int32_t numFrames) override;
    bool onError(oboe::AudioStream* stream, oboe::Result error) override;
    void onErrorAfterClose(oboe::AudioStream* stream, oboe::Result error) override;

private:
    bool openInput(int32_t preset_index);
    bool openOutput();
    void closeStreams();
    void processFrame();
    void prepareResampler(int32_t inputRate);
    void resetResamplerState();
    void resamplePassive(const float* input, int32_t numFrames);

    // Polyphase windowed-sinc FIR (63 taps, 32 phases, 7 kHz cutoff) used to
    // band-limit and decimate 48/44.1 kHz passives to 16 kHz for YAMNet/HeAR.
    // The one-pole IIR let 18-22 kHz energy alias straight into 2-4 kHz.
    static constexpr int32_t kFirTaps = 63;
    static constexpr int32_t kFirPhases = 32;
    alignas(64) float firTaps_[kFirPhases][kFirTaps]{};
    alignas(64) float firHist_[64]{};
    void adaptBandForRate(int32_t rate, int32_t mode, float& fLow, float& fHigh) const;
    static oboe::InputPreset presetFor(int32_t index);

    BbHandle* handle_ = nullptr;
    std::atomic<BbHandle*> pendingHandle_{nullptr};
    std::atomic<BbHandle*> retiredHandle_{nullptr};

    int32_t mode_ = 0;
    int32_t age_ = 0;
    float fLowHz_ = 18200.0f;
    float fHighHz_ = 20500.0f;
    float apneaSec_ = 15.0f;
    bool cpapMode_ = false;

    std::shared_ptr<oboe::AudioStream> inputStream_;
    std::shared_ptr<oboe::AudioStream> outputStream_;
    // Published when a stream opens so the real-time callback never dereferences
    // the control-thread-owned shared_ptrs (which are reset during reopenInput).
    std::atomic<oboe::AudioStream*> inputRaw_{nullptr};
    std::atomic<oboe::AudioStream*> outputRaw_{nullptr};

    alignas(64) float frameBuf_[kFrameN]{};
    alignas(64) float txScratch_[kFrameN]{};
    int32_t frameFill_ = 0;

    SpscRing<float, kTxCapacity> txRing_;
    SpscRing<float, kPassiveCapacity> passiveRing_;

    SeqBlock<kTelemetryLen> telemetrySnapshot_;
    SeqBlock<kWaterfallBins> waterfallSnapshot_;
    SeqBlock<kWaveformLen> waveformSnapshot_;
    SeqBlock<7> passiveStaging_;
    std::atomic<bool> passiveDirty_{false};
    std::atomic<float> pendingImuRms_{0.0f};
    std::atomic<bool> imuDirty_{false};
    std::atomic<bool> ackRequested_{false};
    std::atomic<uint32_t> pendingEvents_{0};

    alignas(64) float telemetryScratch_[kTelemetryLen]{};
    alignas(64) float waterfallScratch_[kWaterfallBins]{};
    alignas(64) float waveformScratch_[kWaveformLen]{};

    // Passive 48/44.1 kHz -> 16 kHz decimator state.
    int32_t firHead_ = 0;
    int64_t firSamples_ = 0;
    double firNextOut_ = 0.0;
    std::atomic<int32_t> sampleRate_{48000};

    std::atomic<bool> running_{false};
    std::atomic<bool> streamFault_{false};
    std::atomic<int32_t> presetIndex_{kPresetUnprocessed};
    std::atomic<int32_t> silentFrames_{0};
    std::atomic<int32_t> underruns_{0};
    std::atomic<uint32_t> passiveDropped_{0};
    std::atomic<double> framesProcessed_{0.0};
    std::atomic<float> lastRxRms_{0.0f};
    std::atomic<int32_t> requestedRate_{48000};
};

}  // namespace breathbud

#endif
