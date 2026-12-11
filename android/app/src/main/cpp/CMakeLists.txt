cmake_minimum_required(VERSION 3.22.1)
project(breathbud_jni CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# The Rust cdylib is built by android/scripts/build_rust_android.ps1 (or .sh) and
# dropped into app/src/main/jniLibs/<abi>/libbreathbud_ffi.so.
set(RUST_JNI_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}")
set(RUST_LIB "${RUST_JNI_DIR}/libbreathbud_ffi.so")
if(NOT EXISTS "${RUST_LIB}")
    message(FATAL_ERROR
        "Missing ${RUST_LIB}. Run android/scripts/build_rust_android.ps1 (Windows) "
        "or android/scripts/build_rust_android.sh (macOS/Linux) before Gradle.")
endif()

# Canonical C header lives with the Rust crate; there is exactly one definition.
set(RUST_FFI_INCLUDE "${CMAKE_CURRENT_SOURCE_DIR}/../../../../../crates/breathbud-ffi/include")
if(NOT EXISTS "${RUST_FFI_INCLUDE}/breathbud_ffi.h")
    message(FATAL_ERROR "Missing crates/breathbud-ffi/include/breathbud_ffi.h")
endif()

find_package(oboe REQUIRED CONFIG)
find_library(log-lib log)

add_library(breathbud_ffi SHARED IMPORTED)
set_target_properties(breathbud_ffi PROPERTIES IMPORTED_LOCATION "${RUST_LIB}")

add_library(breathbud_jni SHARED
    oboe_engine.cpp
    jni_api.cpp)

target_include_directories(breathbud_jni PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}"
    "${RUST_FFI_INCLUDE}")

target_compile_options(breathbud_jni PRIVATE
    -Wall
    -Wextra
    -Wno-unused-parameter
    -fno-exceptions
    -fno-rtti
    -O3)

target_link_libraries(breathbud_jni
    oboe::oboe
    breathbud_ffi
    android
    ${log-lib})
