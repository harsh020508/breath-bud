# BreathBud R8 / ProGuard Rules (Stage 7 Release Hardening)

# 1. JNI & Oboe native entrypoints
-keep class com.breathbud.app.audio.NativeAudioBridge { *; }
-keepclasseswithmembernames class * {
    native <methods>;
}
-keep class com.google.oboe.** { *; }
-dontwarn com.google.oboe.**

# 2. Android components & FileProvider
-keep public class com.breathbud.app.BreathBudApp
-keep public class com.breathbud.app.MainActivity
-keep public class com.breathbud.app.service.BreathBudMonitorService
-keep class androidx.core.content.FileProvider { *; }

# 3. Stage 5 wire models, telemetry & kotlinx-serialization
-keep class com.breathbud.app.cloud.** { *; }
-keep class com.breathbud.app.model.** { *; }
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.SerializationKt
-keep,includedescriptorclasses class com.breathbud.app.**$$serializer { *; }
-keepclassmembers class com.breathbud.app.** {
    *** Companion;
}
-keepclasseswithmembers class com.breathbud.app.** {
    kotlinx.serialization.KSerializer serializer(...);
}

# 4. TensorFlow Lite native delegate & reflection
-keep class org.tensorflow.lite.** { *; }
-dontwarn org.tensorflow.lite.**

# 5. OkHttp / Kotlin coroutines
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
