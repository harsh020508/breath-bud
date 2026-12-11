// Google Oboe full-duplex engine implementation. See oboe_engine.h for the
// contract; every function below is callable from the real-time thread unless it
// is explicitly documented as a control-plane call.
#include "oboe_engine.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <thread>

namespace breathbud {

namespace {
constexpr float kPi = 3.14159265358979323846f;
constexpr float kSilenceRmsThreshold = 1e-6f;  // documented as RMS < 1e-6
constexpr float kPassiveLowpassHz = 6500.0f;
}  // namespace

OboeEngine::~OboeEngine() { stop(); }

oboe::InputPreset OboeEngine::presetFor(int32_t index) {
    switch (index) {
        case kPresetVoiceRecognition:
            return oboe::InputPreset::VoiceRecognition;
        case kPresetGeneric:
            return oboe::InputPreset::Generic;
        case kPresetUnprocessed:
        default:
            return oboe::InputPreset::Unprocessed;
    }
}

void OboeEngine::adaptBandForRate(int32_t rate, int32_t mode, float& fLow, float& fHigh) const {
    if (mode == 0 && rate > 0 && rate < 46000) {
        // Keep LuckyChirp safely below Nyquist on 44.1 kHz HALs (PRD 5.1 fallback).
        const float maxSafe = static_cast<float>(rate) * 0.45f;
        if (fHigh > maxSafe) {
            fHigh = std::min(19500.0f, maxSafe);
            fLow = std::min(fLow, std::max(16500.0f, fHigh - 2000.0f));
        }
    }
}

bool OboeEngine::start(int32_t mode,
                       int32_t age,
                       float f_low_hz,
                       float f_high_hz,
                       float apnea_threshold_sec,
                       bool cpap_mode) {
    stop();

    mode_ = mode;
    age_ = age;
    fLowHz_ = f_low_hz;
    fHighHz_ = f_high_hz;
    apneaSec_ = apnea_threshold_sec;
    cpapMode_ = cpap_mode;

    // 48 kHz is the PRD target; 44.1 kHz is the documented fallback when the HAL
    // refuses 48 kHz outright. Open streams FIRST so we know the real hardware
    // rate before constructing the Rust BreathBudEngine (Fix A.5).
    if (presetIndex_.load(std::memory_order_relaxed) == kPresetFailed) {
        presetIndex_.store(kPresetUnprocessed, std::memory_order_relaxed);
    }
    const int32_t rates[] = {48000, 44100};
    bool opened = false;
    for (int32_t rate : rates) {
        requestedRate_.store(rate, std::memory_order_relaxed);
        if (!openInput(presetIndex_.load(std::memory_order_relaxed))) continue;
        if (!openOutput()) {
            closeStreams();
            continue;
        }
        opened = true;
        break;
    }
    if (!opened) {
        stop();
        return false;
    }

    const int32_t actualRate = sampleRate_.load(std::memory_order_relaxed);
    float effLow = fLowHz_;
    float effHigh = fHighHz_;
    adaptBandForRate(actualRate, mode_, effLow, effHigh);

    handle_ = bb_ffi_create(static_cast<uint32_t>(actualRate),
                            static_cast<uint32_t>(mode_),
                            static_cast<uint32_t>(age_),
                            effLow,
                            effHigh,
                            apneaSec_,
                            cpapMode_ ? 1u : 0u);
    if (handle_ == nullptr) {
        stop();
        return false;
    }

    // Seed 1 initial TX chirp/noise frame before starting output so speaker emits immediately.
    if (bb_ffi_prime_tx(handle_, txScratch_) == BB_OK) {
        txRing_.pushAll(txScratch_, kFrameN);
    }

    underruns_.store(0, std::memory_order_relaxed);
    passiveDropped_.store(0, std::memory_order_relaxed);
    framesProcessed_.store(0.0, std::memory_order_relaxed);
    silentFrames_.store(0, std::memory_order_relaxed);
    streamFault_.store(false, std::memory_order_relaxed);
    pendingEvents_.store(0, std::memory_order_relaxed);
    passiveDirty_.store(false, std::memory_order_relaxed);
    imuDirty_.store(false, std::memory_order_relaxed);
    ackRequested_.store(false, std::memory_order_relaxed);

    running_.store(true, std::memory_order_release);
    if (outputStream_->requestStart() != oboe::Result::OK) {
        stop();
        return false;
    }
    if (inputStream_->requestStart() != oboe::Result::OK) {
        stop();
        return false;
    }
    return true;
}

bool OboeEngine::reconfigureBand(int32_t mode, float f_low_hz, float f_high_hz) {
    if (!running_.load(std::memory_order_acquire)) return false;

    if (BbHandle* stale = retiredHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        bb_ffi_destroy(stale);
    }
    if (BbHandle* unconsumed = pendingHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        bb_ffi_destroy(unconsumed);
    }

    mode_ = mode;
    fLowHz_ = f_low_hz;
    fHighHz_ = f_high_hz;

    const int32_t actualRate = sampleRate_.load(std::memory_order_relaxed);
    float effLow = fLowHz_;
    float effHigh = fHighHz_;
    adaptBandForRate(actualRate, mode_, effLow, effHigh);

    BbHandle* next = bb_ffi_create(static_cast<uint32_t>(actualRate),
                                   static_cast<uint32_t>(mode_),
                                   static_cast<uint32_t>(age_),
                                   effLow,
                                   effHigh,
                                   apneaSec_,
                                   cpapMode_ ? 1u : 0u);
    if (next == nullptr) return false;

    pendingHandle_.store(next, std::memory_order_release);
    // Wait up to 120 ms (~5 audio frames) on the control thread for the audio
    // thread to swap handles cleanly with zero locks on the callback thread.
    for (int i = 0; i < 60; ++i) {
        if (pendingHandle_.load(std::memory_order_acquire) == nullptr) {
            if (BbHandle* old = retiredHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
                bb_ffi_destroy(old);
            }
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    // Stream stalled before swapping; retract cleanly without leaking.
    if (BbHandle* retract = pendingHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        bb_ffi_destroy(retract);
    }
    return false;
}

void OboeEngine::stop() {
    running_.store(false, std::memory_order_release);
    closeStreams();
    if (BbHandle* pending = pendingHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        bb_ffi_destroy(pending);
    }
    if (BbHandle* retired = retiredHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        bb_ffi_destroy(retired);
    }
    if (handle_ != nullptr) {
        bb_ffi_destroy(handle_);
        handle_ = nullptr;
    }
    frameFill_ = 0;
    txRing_.clear();
    passiveRing_.clear();
    lowpassState_ = 0.0f;
    resamplePhase_ = 0.0;
    silentFrames_.store(0, std::memory_order_relaxed);
    lastRxRms_.store(0.0f, std::memory_order_relaxed);
    pendingEvents_.store(0, std::memory_order_relaxed);
    passiveDirty_.store(false, std::memory_order_relaxed);
    imuDirty_.store(false, std::memory_order_relaxed);
    ackRequested_.store(false, std::memory_order_relaxed);
}

void OboeEngine::closeStreams() {
    auto close = [](std::shared_ptr<oboe::AudioStream>& stream) {
        if (!stream) return;
        stream->requestStop();
        stream->close();
        stream.reset();
    };
    close(outputStream_);
    close(inputStream_);
}

bool OboeEngine::openInput(int32_t preset_index) {
    oboe::AudioStreamBuilder builder;
    builder.setDirection(oboe::Direction::Input);
    builder.setPerformanceMode(oboe::PerformanceMode::LowLatency);
    builder.setSharingMode(oboe::SharingMode::Exclusive);
    builder.setFormat(oboe::AudioFormat::Float);
    builder.setFormatConversionAllowed(true);
    builder.setChannelCount(1);
    builder.setChannelConversionAllowed(true);
    builder.setSampleRate(requestedRate_.load(std::memory_order_relaxed));
    builder.setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium);
    builder.setInputPreset(presetFor(preset_index));
    // Never set Usage::VoiceCommunication on input: that engages OEM VoIP AEC/ducking.
    builder.setDataCallback(this);
    builder.setErrorCallback(this);

    oboe::Result result = builder.openStream(inputStream_);
    if (result != oboe::Result::OK) {
        // Shared mode lets Oboe deliver reliable HAL bursts on strict OEMs.
        builder.setSharingMode(oboe::SharingMode::Shared);
        result = builder.openStream(inputStream_);
    }
    if (result != oboe::Result::OK) {
        builder.setPerformanceMode(oboe::PerformanceMode::None);
        result = builder.openStream(inputStream_);
    }
    if (result != oboe::Result::OK) return false;

    const int32_t inBurst = std::max<int32_t>(1, inputStream_->getFramesPerBurst());
    inputStream_->setBufferSizeInFrames(std::max<int32_t>(inBurst * 4, kFrameN * 2));
    const int32_t actual = inputStream_->getSampleRate();
    sampleRate_.store(actual > 0 ? actual : requestedRate_.load(std::memory_order_relaxed),
                      std::memory_order_relaxed);
    return true;
}

bool OboeEngine::openOutput() {
    const int32_t targetRate = sampleRate_.load(std::memory_order_relaxed);
    oboe::AudioStreamBuilder builder;
    builder.setDirection(oboe::Direction::Output);
    builder.setPerformanceMode(oboe::PerformanceMode::LowLatency);
    builder.setSharingMode(oboe::SharingMode::Exclusive);
    builder.setFormat(oboe::AudioFormat::Float);
    builder.setFormatConversionAllowed(true);
    builder.setChannelCount(1);
    builder.setChannelConversionAllowed(true);
    // Match the rate the input stream actually got, so the two clocks agree.
    builder.setSampleRate(targetRate);
    builder.setSampleRateConversionQuality(oboe::SampleRateConversionQuality::Medium);
    builder.setUsage(oboe::Usage::Media);
    builder.setDataCallback(this);
    builder.setErrorCallback(this);

    oboe::Result result = builder.openStream(outputStream_);
    if (result == oboe::Result::OK && outputStream_->getSampleRate() != targetRate) {
        outputStream_->close();
        outputStream_.reset();
        result = oboe::Result::ErrorInvalidRate;
    }
    if (result != oboe::Result::OK) {
        builder.setSharingMode(oboe::SharingMode::Shared);
        result = builder.openStream(outputStream_);
    }
    if (result != oboe::Result::OK) {
        builder.setPerformanceMode(oboe::PerformanceMode::None);
        result = builder.openStream(outputStream_);
    }
    if (result != oboe::Result::OK) return false;

    const int32_t outBurst = std::max<int32_t>(1, outputStream_->getFramesPerBurst());
    outputStream_->setBufferSizeInFrames(std::max<int32_t>(outBurst * 4, kFrameN * 2));
    return true;
}

int32_t OboeEngine::reopenInput(int32_t preset_index) {
    if (!running_.load(std::memory_order_acquire)) return kPresetFailed;
    if (preset_index < kPresetUnprocessed || preset_index > kPresetGeneric) {
        preset_index = kPresetGeneric;
    }

    const int32_t prevRate = sampleRate_.load(std::memory_order_relaxed);
    if (inputStream_) {
        inputStream_->requestStop();
        inputStream_->close();
        inputStream_.reset();
    }
    frameFill_ = 0;

    for (int32_t index = preset_index; index <= kPresetGeneric; ++index) {
        if (!openInput(index)) continue;
        presetIndex_.store(index, std::memory_order_relaxed);
        resetSilentFrames();

        // While inputStream_ is stopped, processFrame() cannot run, so we can
        // safely rebuild the Rust handle if the new HAL preset changed sample rate.
        const int32_t newRate = sampleRate_.load(std::memory_order_relaxed);
        if (newRate > 0 && newRate != prevRate) {
            float effLow = fLowHz_;
            float effHigh = fHighHz_;
            adaptBandForRate(newRate, mode_, effLow, effHigh);
            BbHandle* rebuilt = bb_ffi_create(static_cast<uint32_t>(newRate),
                                              static_cast<uint32_t>(mode_),
                                              static_cast<uint32_t>(age_),
                                              effLow,
                                              effHigh,
                                              apneaSec_,
                                              cpapMode_ ? 1u : 0u);
            if (rebuilt != nullptr) {
                if (handle_ != nullptr) bb_ffi_destroy(handle_);
                handle_ = rebuilt;
            }
            if (outputStream_) {
                outputStream_->requestStop();
                outputStream_->close();
                outputStream_.reset();
            }
            txRing_.clear();
            if (openOutput()) {
                if (handle_ != nullptr && bb_ffi_prime_tx(handle_, txScratch_) == BB_OK) {
                    txRing_.pushAll(txScratch_, kFrameN);
                }
                outputStream_->requestStart();
            }
            lowpassState_ = 0.0f;
            resamplePhase_ = 0.0;
        }

        if (inputStream_->requestStart() == oboe::Result::OK) return index;
        inputStream_->close();
        inputStream_.reset();
    }

    presetIndex_.store(kPresetFailed, std::memory_order_relaxed);
    streamFault_.store(true, std::memory_order_relaxed);
    return kPresetFailed;
}

void OboeEngine::setPassiveAudio(float gasp_prob,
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
                                 bool has_hear_verified_wheeze) {
    uint32_t flags = 0;
    if (gasp_event) flags |= 1u << 0;
    if (cough_event) flags |= 1u << 1;
    if (speech_music_gate) flags |= 1u << 2;
    if (recovery_gasp) flags |= 1u << 3;
    if (cpap_leak) flags |= 1u << 4;
    if (has_hear_verified_wheeze) flags |= 1u << 5;
    float packed[7] = {
        gasp_prob,
        snore_prob,
        wheeze_prob,
        cough_prob,
        snore_dropout_s,
        hear_verified_wheeze,
        static_cast<float>(flags),
    };
    passiveStaging_.write(packed);
    passiveDirty_.store(true, std::memory_order_release);
}

void OboeEngine::setImuVibration(float linear_accel_rms) {
    pendingImuRms_.store(linear_accel_rms, std::memory_order_relaxed);
    imuDirty_.store(true, std::memory_order_release);
}

void OboeEngine::acknowledgeOk() {
    ackRequested_.store(true, std::memory_order_release);
}

uint32_t OboeEngine::copyTelemetry(float* dst, uint32_t capacity) const {
    if (dst == nullptr || capacity == 0) return 0;
    float snapshot[kTelemetryLen];
    if (!telemetrySnapshot_.read(snapshot)) {
        return 0;
    }
    const uint32_t n = std::min<uint32_t>(capacity, kTelemetryLen);
    std::memcpy(dst, snapshot, n * sizeof(float));
    return n;
}

uint32_t OboeEngine::copyWaterfall(float* dst, uint32_t capacity) const {
    if (dst == nullptr || capacity == 0) return 0;
    float snapshot[kWaterfallBins];
    if (!waterfallSnapshot_.read(snapshot)) return 0;
    const uint32_t n = std::min<uint32_t>(capacity, kWaterfallBins);
    std::memcpy(dst, snapshot, n * sizeof(float));
    return n;
}

uint32_t OboeEngine::copyWaveform(float* dst, uint32_t capacity) const {
    if (dst == nullptr || capacity == 0) return 0;
    float snapshot[kWaveformLen];
    if (!waveformSnapshot_.read(snapshot)) return 0;
    const uint32_t n = std::min<uint32_t>(capacity, kWaveformLen);
    std::memcpy(dst, snapshot, n * sizeof(float));
    return n;
}

uint32_t OboeEngine::readPassive(float* dst, uint32_t count) {
    if (dst == nullptr || count == 0) return 0;
    return static_cast<uint32_t>(passiveRing_.pop(dst, static_cast<size_t>(count)));
}

void OboeEngine::resamplePassive(const float* input, int32_t numFrames) {
    const float rate = static_cast<float>(sampleRate_.load(std::memory_order_relaxed));
    if (rate <= 0.0f) return;
    const float alpha = 1.0f - std::exp(-2.0f * kPi * kPassiveLowpassHz / rate);
    const double step = static_cast<double>(kPassiveRate) / static_cast<double>(rate);
    for (int32_t i = 0; i < numFrames; ++i) {
        lowpassState_ += alpha * (input[i] - lowpassState_);
        resamplePhase_ += step;
        while (resamplePhase_ >= 1.0) {
            resamplePhase_ -= 1.0;
            if (!passiveRing_.push(lowpassState_)) {
                passiveDropped_.fetch_add(1, std::memory_order_relaxed);
            }
        }
    }
}

void OboeEngine::processFrame() {
    if (BbHandle* next = pendingHandle_.exchange(nullptr, std::memory_order_acq_rel)) {
        retiredHandle_.store(handle_, std::memory_order_release);
        handle_ = next;
    }
    if (handle_ == nullptr) return;
    if (ackRequested_.exchange(false, std::memory_order_acq_rel)) {
        bb_ffi_ack_ok(handle_);
    }
    if (imuDirty_.exchange(false, std::memory_order_acq_rel)) {
        bb_ffi_set_imu_vibration(handle_, pendingImuRms_.load(std::memory_order_relaxed));
    }
    if (passiveDirty_.load(std::memory_order_acquire)) {
        float packed[7]{};
        if (passiveStaging_.read(packed)) {
            passiveDirty_.store(false, std::memory_order_release);
            const uint32_t flags = static_cast<uint32_t>(packed[6]);
            bb_ffi_set_passive_audio(
                handle_,
                packed[0],
                (flags & (1u << 0)) ? 1u : 0u,
                packed[1],
                packed[2],
                packed[3],
                (flags & (1u << 1)) ? 1u : 0u,
                (flags & (1u << 2)) ? 1u : 0u,
                packed[4],
                (flags & (1u << 3)) ? 1u : 0u,
                (flags & (1u << 4)) ? 1u : 0u,
                packed[5],
                (flags & (1u << 5)) ? 1u : 0u);
        }
    }
    if (bb_ffi_process_frame(handle_, frameBuf_, txScratch_) != BB_OK) {
        streamFault_.store(true, std::memory_order_relaxed);
        return;
    }

    // OEM silence detection & Tier 1 vocal-energy RMS.
    float acc = 0.0f;
    for (int32_t i = 0; i < kFrameN; ++i) acc += frameBuf_[i] * frameBuf_[i];
    const float rms = std::sqrt(acc / static_cast<float>(kFrameN));
    lastRxRms_.store(rms, std::memory_order_relaxed);
    if (rms < kSilenceRmsThreshold) {
        silentFrames_.fetch_add(1, std::memory_order_relaxed);
    } else {
        silentFrames_.store(0, std::memory_order_relaxed);
    }

    if (bb_ffi_copy_telemetry(handle_, telemetryScratch_, kTelemetryLen) ==
        static_cast<uint32_t>(kTelemetryLen)) {
        telemetrySnapshot_.write(telemetryScratch_);
        const int32_t ev = static_cast<int32_t>(telemetryScratch_[BB_TELEM_EVENT] + 0.5f);
        if (ev > 0 && ev < 31) {
            pendingEvents_.fetch_or(1u << ev, std::memory_order_release);
        }
    }
    if (bb_ffi_copy_waterfall(handle_, waterfallScratch_, kWaterfallBins) ==
        static_cast<uint32_t>(kWaterfallBins)) {
        waterfallSnapshot_.write(waterfallScratch_);
    }
    if (bb_ffi_copy_waveform(handle_, waveformScratch_, kWaveformLen) ==
        static_cast<uint32_t>(kWaveformLen)) {
        waveformSnapshot_.write(waveformScratch_);
    }

    txRing_.pushAll(txScratch_, kFrameN);
    framesProcessed_.store(
        framesProcessed_.load(std::memory_order_relaxed) + 1.0, std::memory_order_relaxed);
}

oboe::DataCallbackResult OboeEngine::onAudioReady(oboe::AudioStream* stream,
                                                  void* audioData,
                                                  int32_t numFrames) {
    if (audioData == nullptr || numFrames <= 0) {
        return oboe::DataCallbackResult::Continue;
    }

    if (stream == inputStream_.get()) {
        const auto* input = static_cast<const float*>(audioData);
        resamplePassive(input, numFrames);

        int32_t offset = 0;
        while (offset < numFrames) {
            const int32_t space = kFrameN - frameFill_;
            const int32_t take = (numFrames - offset) < space ? (numFrames - offset) : space;
            std::memcpy(frameBuf_ + frameFill_, input + offset,
                        static_cast<size_t>(take) * sizeof(float));
            frameFill_ += take;
            offset += take;
            if (frameFill_ >= kFrameN) {
                processFrame();
                frameFill_ = 0;
            }
        }
        return oboe::DataCallbackResult::Continue;
    }

    auto* output = static_cast<float*>(audioData);
    const size_t got = txRing_.pop(output, static_cast<size_t>(numFrames));
    if (got < static_cast<size_t>(numFrames)) {
        std::memset(output + got, 0,
                    (static_cast<size_t>(numFrames) - got) * sizeof(float));
        underruns_.fetch_add(1, std::memory_order_relaxed);
    }
    return oboe::DataCallbackResult::Continue;
}

bool OboeEngine::onError(oboe::AudioStream* /*stream*/, oboe::Result /*error*/) {
    streamFault_.store(true, std::memory_order_release);
    return true;
}

void OboeEngine::onErrorAfterClose(oboe::AudioStream* /*stream*/, oboe::Result /*error*/) {
    streamFault_.store(true, std::memory_order_release);
}

}  // namespace breathbud
