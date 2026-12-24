import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

android {
    namespace = "com.breathbud.app"
    compileSdk = 36
    // Keep in lockstep with scripts/build_rust_android.* and the SDK probe in
    // the Stage 6 handoff block.
    ndkVersion = "27.2.12479018"

    defaultConfig {
        applicationId = "com.breathbud.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 13
        versionName = "1.0.3"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        externalNativeBuild {
            cmake {
                cppFlags += listOf("-std=c++17", "-fno-exceptions", "-fno-rtti")
                arguments += listOf("-DANDROID_STL=c++_shared")
            }
        }
    }

    buildFeatures {
        compose = true
        prefab = true
        buildConfig = true
    }

    // Cloud endpoints are compile-time values so the APK never parses a config
    // file at runtime. Blank values keep the app fully local (Stage 5 rule).
    defaultConfig {
        buildConfigField(
            "String",
            "SUPABASE_URL",
            "\"${project.findProperty("breathbud.supabaseUrl") ?: ""}\"",
        )
        buildConfigField(
            "String",
            "SUPABASE_ANON_KEY",
            "\"${project.findProperty("breathbud.supabaseAnonKey") ?: ""}\"",
        )
        buildConfigField(
            "String",
            "WORKER_URL",
            "\"${project.findProperty("breathbud.workerUrl") ?: ""}\"",
        )
        buildConfigField(
            "String",
            "NTFY_SERVER",
            "\"${project.findProperty("breathbud.ntfyServer") ?: "https://ntfy.sh"}\"",
        )
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}", "/META-INF/DEPENDENCIES")
        jniLibs.useLegacyPackaging = false
    }

    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64")
            isUniversalApk = true
        }
    }

    signingConfigs {
        val ksPropsFile = rootProject.file("keystore.properties")
        if (ksPropsFile.exists()) {
            create("release") {
                val props = Properties().apply {
                    ksPropsFile.inputStream().use { load(it) }
                }
                val sf = props.getProperty("storeFile", "")
                if (sf.isNotBlank()) {
                    storeFile = rootProject.file(sf)
                }
                storePassword = props.getProperty("storePassword", "")
                keyAlias = props.getProperty("keyAlias", "")
                keyPassword = props.getProperty("keyPassword", "")
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            val releaseSigning = signingConfigs.findByName("release")
            if (releaseSigning != null) {
                signingConfig = releaseSigning
            }
        }
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.isReturnDefaultValues = true
    }

    lint {
        warningsAsErrors = false
        abortOnError = true
        disable += setOf("GradleDependency", "OldTargetApi", "NewerVersionAvailable")
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-service:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")

    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    androidTestImplementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    // Phoenix-protocol Realtime client for the caregiver watch view (Stage 5
    // contract, same topic/event names). No other network use.
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // Full-duplex low-latency audio. The AAR ships a prefab package, so CMake
    // resolves it with find_package(oboe REQUIRED CONFIG).
    implementation("com.google.oboe:oboe:1.9.0")

    // YAMNet: the same yamnet.tflite shipped with the PWA, copied into assets by
    // scripts/build_rust_android.*. No audio ever leaves this process.
    implementation("org.tensorflow:tensorflow-lite:2.16.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation(kotlin("test"))
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")

    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test:rules:1.6.1")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
