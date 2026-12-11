/*
 * breathbud_ffi.h - BreathBud Stage 6 C ABI for Android/Google Oboe.
 *
 * The Android audio engine links libbreathbud_ffi.so and keeps one opaque
 * BbHandle. Only scalar telemetry, the CIR waterfall row and the band-passed
 * displacement tail cross this boundary; raw audio never leaves RAM.
 *
 * Allocation contract: bb_ffi_create() allocates once. Every function below is
 * allocation free and none take a blocking lock. The caller serialises
 * bb_ffi_process_frame() on exactly one DSP thread.
 *
 * Include this header from C++ (extern "C" is handled) and from JNI glue.
 */
#ifndef BREATHBUD_FFI_H
#define BREATHBUD_FFI_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Bumped whenever a buffer length or telemetry index changes. */
#define BB_FFI_ABI_VERSION 5u

#define BB_OK 0
#define BB_ERR_NULL (-1)
#define BB_ERR_ARG (-2)

/* 1024 samples per full-duplex frame (512 chirp + 512 guard). */
#define BB_FFI_FRAME_N 1024u
/* CIR bins exported to the waterfall: 0..1.83 m at 48 kHz. */
#define BB_FFI_WATERFALL_BINS 512u
/* Band-passed displacement samples for the waveform view. */
#define BB_FFI_WAVEFORM_LEN 256u
/* f32 scalars in one telemetry block. */
#define BB_FFI_TELEM_LEN 40u

/* Telemetry index map. Keep in lockstep with crates/breathbud-ffi/src/lib.rs,
 * BreathBudNative.kt and the Stage 3 TypeScript abi.ts. */
typedef enum {
    BB_TELEM_FRAME = 0,
    BB_TELEM_STATE = 1,
    BB_TELEM_EVENT = 2,
    BB_TELEM_FAULT = 3,
    BB_TELEM_TIER = 4,
    BB_TELEM_SQI = 5,
    BB_TELEM_SNR_DB = 6,
    BB_TELEM_BPM = 7,
    BB_TELEM_BREATH_INTERVALS = 8,
    BB_TELEM_DISPLACEMENT_MM = 9,
    BB_TELEM_TIDAL_PCT = 10,
    BB_TELEM_HILBERT = 11,
    BB_TELEM_PARADOX_CORR = 12,
    BB_TELEM_PARADOXICAL = 13,
    BB_TELEM_HYPOPNEA = 14,
    BB_TELEM_AGONAL = 15,
    BB_TELEM_APNEA_S = 16,
    BB_TELEM_MOTION_MM_S = 17,
    BB_TELEM_LOCKED_RANGE_CM = 18,
    BB_TELEM_LOCKED_BIN = 19,
    BB_TELEM_LOCKED = 20,
    BB_TELEM_K0_BIN = 21,
    BB_TELEM_K0_LEVEL_DB = 22,
    BB_TELEM_K0_CAL_DB = 23,
    BB_TELEM_K0_JITTER = 24,
    BB_TELEM_NEAR_DB = 25,
    BB_TELEM_FAR_DB = 26,
    BB_TELEM_NEAR_CAL_DB = 27,
    BB_TELEM_FAR_CAL_DB = 28,
    BB_TELEM_BCG = 29,
    BB_TELEM_COUGH_COUNT = 30,
    BB_TELEM_BG_DELTA = 31,
    BB_TELEM_BODY_PRESENT = 32,
    BB_TELEM_P2P_MM = 33,
    BB_TELEM_ARC_X = 34,
    BB_TELEM_ARC_Y = 35,
    BB_TELEM_ARC_RADIUS = 36,
    BB_TELEM_ARC_RMS = 37,
    BB_TELEM_ARC_CONVERGED = 38,
    BB_TELEM_FRAME_RATE_HZ = 39
} bb_telemetry_index;

/* Engine state values, matching breathbud_core::SentinelState. */
typedef enum {
    BB_STATE_CALIBRATING = 0,
    BB_STATE_MONITORING = 1,
    BB_STATE_MOTION_PAUSE = 2,
    BB_STATE_BED_EMPTY = 3,
    BB_STATE_SENSOR_FAULT = 4,
    BB_STATE_TIERED_ESCALATION = 5
} bb_sentinel_state;

typedef struct BbHandle BbHandle;

/*
 * Create an engine. Returns NULL when a parameter is out of range.
 *   mode: 0 = LuckyChirp, 1 = WhiteNoise
 *   age:  0 = Adult, 1 = Child, 2 = Infant
 *   cpap_mode: 0 or 1
 * Release with bb_ffi_destroy().
 */
BbHandle *bb_ffi_create(uint32_t sample_rate,
                        uint32_t mode,
                        uint32_t age,
                        float f_low_hz,
                        float f_high_hz,
                        float apnea_threshold_sec,
                        uint32_t cpap_mode);

/* Release an engine. NULL is ignored. */
void bb_ffi_destroy(BbHandle *handle);

/* Copy the initial 1024-sample transmit frame before starting audio output. */
int32_t bb_ffi_prime_tx(const BbHandle *handle, float *tx_1024);

/*
 * One full-duplex frame: 1024 input floats in, 1024 transmit floats out.
 * Returns BB_OK, BB_ERR_NULL or BB_ERR_ARG. Performs zero heap allocations.
 */
int32_t bb_ffi_process_frame(BbHandle *handle,
                             const float *rx_1024,
                             float *tx_1024);

/*
 * Stage 4 scalar passive-audio hop (all raw audio stays in the Kotlin worker):
 * probabilities are clamped to 0..1, booleans are 0/non-zero. `has_hear` gates
 * the optional HeAR-verified wheeze value.
 */
int32_t bb_ffi_set_passive_audio(BbHandle *handle,
                                 float gasp_prob,
                                 uint32_t gasp_event,
                                 float snore_prob,
                                 float wheeze_prob,
                                 float cough_prob,
                                 uint32_t cough_event,
                                 uint32_t speech_music_gate,
                                 float snore_dropout_s,
                                 uint32_t recovery_gasp,
                                 uint32_t cpap_leak,
                                 float hear_verified_wheeze,
                                 uint32_t has_hear_verified_wheeze);

/* 25 Hz chassis IMU linear-acceleration RMS, m/s^2. */
int32_t bb_ffi_set_imu_vibration(BbHandle *handle, float linear_accel_rms);

/* Cancel escalation (tap, spoken reply or deliberate movement). */
int32_t bb_ffi_ack_ok(BbHandle *handle);

/* Copy the latest telemetry block. Returns the number of floats written. */
uint32_t bb_ffi_copy_telemetry(const BbHandle *handle, float *out, uint32_t capacity);

/* Copy the latest waterfall row in dB. Returns the number of floats written. */
uint32_t bb_ffi_copy_waterfall(const BbHandle *handle, float *out, uint32_t capacity);

/* Copy the latest band-passed displacement tail in mm. Returns floats written. */
uint32_t bb_ffi_copy_waveform(const BbHandle *handle, float *out, uint32_t capacity);

uint32_t bb_ffi_abi_version(void);
uint32_t bb_ffi_frame_n(void);
uint32_t bb_ffi_telemetry_len(void);
uint32_t bb_ffi_waterfall_len(void);
uint32_t bb_ffi_waveform_len(void);

/* Frames processed so far; a watchdog can detect a stalled DSP thread. */
double bb_ffi_frames_processed(const BbHandle *handle);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif /* BREATHBUD_FFI_H */
