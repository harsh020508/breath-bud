// JNI surface for NativeAudioBridge.kt. Everything here is control-plane or a
// ~25 Hz telemetry poll; the audio callback itself never touches the JVM.
#include <jni.h>

#include <atomic>
#include <memory>
#include <mutex>

#include "oboe_engine.h"

namespace {
std::mutex gMutex;
std::unique_ptr<breathbud::OboeEngine> gEngineOwner;
// Published copy for the lock-free getters. `nativeStart` creates the engine on
// whatever thread starts the night, while the 25 Hz poll coroutine reads
// sampleRate()/isRunning()/framesProcessed() concurrently. Reading the
// unique_ptr itself there is a data race on a non-atomic pointer (and a torn read
// can surface as a bogus 0 Hz sample rate); the atomic load is well defined.
std::atomic<breathbud::OboeEngine*> gEngine{nullptr};

breathbud::OboeEngine* engine() { return gEngine.load(std::memory_order_acquire); }

breathbud::OboeEngine* ensureEngineLocked() {
    if (breathbud::OboeEngine* existing = engine()) return existing;
    gEngineOwner = std::make_unique<breathbud::OboeEngine>();
    gEngine.store(gEngineOwner.get(), std::memory_order_release);
    return gEngineOwner.get();
}
}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeStart(JNIEnv*, jobject,
                                                           jint mode, jint age,
                                                           jfloat fLowHz, jfloat fHighHz,
                                                           jfloat apneaSec, jboolean cpap) {
    std::lock_guard<std::mutex> lock(gMutex);
    breathbud::OboeEngine* e = ensureEngineLocked();
    return e->start(mode, age, fLowHz, fHighHz, apneaSec, cpap == JNI_TRUE) ? JNI_TRUE
                                                                           : JNI_FALSE;
}

JNIEXPORT jboolean JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeReconfigureBand(JNIEnv*, jobject,
                                                                     jint mode,
                                                                     jfloat fLowHz,
                                                                     jfloat fHighHz) {
    std::lock_guard<std::mutex> lock(gMutex);
    breathbud::OboeEngine* e = engine();
    if (e == nullptr) return JNI_FALSE;
    return e->reconfigureBand(mode, fLowHz, fHighHz) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeStop(JNIEnv*, jobject) {
    std::lock_guard<std::mutex> lock(gMutex);
    if (breathbud::OboeEngine* e = engine()) e->stop();
}

JNIEXPORT jboolean JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeIsRunning(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return (e != nullptr && e->isRunning()) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeReopenInput(JNIEnv*, jobject,
                                                                jint presetIndex) {
    std::lock_guard<std::mutex> lock(gMutex);
    breathbud::OboeEngine* e = engine();
    if (e == nullptr) return breathbud::kPresetFailed;
    return e->reopenInput(presetIndex);
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeInputPreset(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? breathbud::kPresetFailed : e->inputPreset();
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeSampleRate(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0 : e->sampleRate();
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeSilentFrames(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0 : e->silentFrames();
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeResetSilence(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    if (e != nullptr) e->resetSilentFrames();
}

JNIEXPORT jboolean JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeStreamFault(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return (e != nullptr && e->streamFault()) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeClearStreamFault(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    if (e != nullptr) e->clearStreamFault();
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeUnderruns(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0 : e->underruns();
}

JNIEXPORT jdouble JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeFramesProcessed(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0.0 : e->framesProcessed();
}

JNIEXPORT jfloat JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeRxRms(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0.0f : e->rxRms();
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeSetPassive(
        JNIEnv*, jobject,
        jfloat gaspProb, jboolean gaspEvent,
        jfloat snoreProb, jfloat wheezeProb,
        jfloat coughProb, jboolean coughEvent,
        jboolean speechMusicGate,
        jfloat snoreDropoutS, jboolean recoveryGasp,
        jboolean cpapLeak,
        jfloat hearWheeze, jboolean hasHearWheeze) {
    breathbud::OboeEngine* e = engine();
    if (e == nullptr) return;
    e->setPassiveAudio(gaspProb, gaspEvent == JNI_TRUE, snoreProb, wheezeProb, coughProb,
                       coughEvent == JNI_TRUE, speechMusicGate == JNI_TRUE, snoreDropoutS,
                       recoveryGasp == JNI_TRUE, cpapLeak == JNI_TRUE, hearWheeze,
                       hasHearWheeze == JNI_TRUE);
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeSetImu(JNIEnv*, jobject, jfloat rms) {
    breathbud::OboeEngine* e = engine();
    if (e != nullptr) e->setImuVibration(rms);
}

JNIEXPORT void JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeAck(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    if (e != nullptr) e->acknowledgeOk();
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeCopyTelemetry(JNIEnv* env, jobject,
                                                                  jfloatArray out) {
    breathbud::OboeEngine* e = engine();
    if (e == nullptr || out == nullptr) return 0;
    const jsize len = env->GetArrayLength(out);
    if (len <= 0) return 0;
    jfloat* dst = env->GetFloatArrayElements(out, nullptr);
    if (dst == nullptr) return 0;
    const uint32_t written = e->copyTelemetry(dst, static_cast<uint32_t>(len));
    env->ReleaseFloatArrayElements(out, dst, 0);
    return static_cast<jint>(written);
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeCopyWaterfall(JNIEnv* env, jobject,
                                                                  jfloatArray out) {
    breathbud::OboeEngine* e = engine();
    if (e == nullptr || out == nullptr) return 0;
    const jsize len = env->GetArrayLength(out);
    if (len <= 0) return 0;
    jfloat* dst = env->GetFloatArrayElements(out, nullptr);
    if (dst == nullptr) return 0;
    const uint32_t written = e->copyWaterfall(dst, static_cast<uint32_t>(len));
    env->ReleaseFloatArrayElements(out, dst, 0);
    return static_cast<jint>(written);
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeCopyWaveform(JNIEnv* env, jobject,
                                                                 jfloatArray out) {
    breathbud::OboeEngine* e = engine();
    if (e == nullptr || out == nullptr) return 0;
    const jsize len = env->GetArrayLength(out);
    if (len <= 0) return 0;
    jfloat* dst = env->GetFloatArrayElements(out, nullptr);
    if (dst == nullptr) return 0;
    const uint32_t written = e->copyWaveform(dst, static_cast<uint32_t>(len));
    env->ReleaseFloatArrayElements(out, dst, 0);
    return static_cast<jint>(written);
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeTakePendingEvents(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0 : static_cast<jint>(e->takePendingEvents());
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeReadPassive(JNIEnv* env, jobject,
                                                                 jfloatArray out,
                                                                 jint offset, jint count) {
    breathbud::OboeEngine* e = engine();
    if (e == nullptr || out == nullptr || count <= 0) return 0;
    const jsize len = env->GetArrayLength(out);
    if (offset < 0 || offset >= len) return 0;
    const jint limit = (len - offset) < count ? (len - offset) : count;
    jfloat* dst = env->GetFloatArrayElements(out, nullptr);
    if (dst == nullptr) return 0;
    const uint32_t read = e->readPassive(dst + offset, static_cast<uint32_t>(limit));
    env->ReleaseFloatArrayElements(out, dst, 0);
    return static_cast<jint>(read);
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativePassiveDropped(JNIEnv*, jobject) {
    breathbud::OboeEngine* e = engine();
    return e == nullptr ? 0 : static_cast<jint>(e->passiveDropped());
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativePassiveCapacity(JNIEnv*, jobject) {
    return breathbud::kPassiveCapacity;
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeAbiVersion(JNIEnv*, jobject) {
    return static_cast<jint>(bb_ffi_abi_version());
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeFrameN(JNIEnv*, jobject) {
    return breathbud::kFrameN;
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeTelemetryLen(JNIEnv*, jobject) {
    return breathbud::kTelemetryLen;
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeWaterfallLen(JNIEnv*, jobject) {
    return breathbud::kWaterfallBins;
}

JNIEXPORT jint JNICALL
Java_com_breathbud_app_audio_NativeAudioBridge_nativeWaveformLen(JNIEnv*, jobject) {
    return breathbud::kWaveformLen;
}

}  // extern "C"
