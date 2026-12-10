import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("com.google.devtools.ksp")
}

// Same package id and signing key as the Cut Log / WebView app, so this installs over it and keeps its prefs
// (token + server address live in SharedPreferences "cutlog").
val keystore = File(rootDir, "../android/keystore.jks")
val defaultServer = File(rootDir, "../android/server.url").takeIf { it.exists() }?.readText()?.trim() ?: ""

android {
    namespace = "org.sakethmetta.cutlog"
    compileSdk = 37

    defaultConfig {
        applicationId = "org.sakethmetta.cutlog"
        minSdk = 29
        targetSdk = 36
        versionCode = 39
        versionName = "3.15.0"
        buildConfigField("String", "SERVER_URL", "\"$defaultServer\"")
        // Kokoro (sherpa-onnx) ships native code for 4 ABIs; phones only need arm64 (keeps the APK ~15 MB smaller).
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    signingConfigs {
        create("cutlog") {
            storeFile = keystore
            storePassword = providers.gradleProperty("cutlogKeyPassword").orNull ?: System.getenv("CUTLOG_KEY_PASSWORD")
            keyAlias = "cutlog"
            keyPassword = providers.gradleProperty("cutlogKeyPassword").orNull ?: System.getenv("CUTLOG_KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            // R8 drops the unused Material icons (debug APK is 75 MB). Obfuscation off (proguard-rules.pro).
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName("cutlog")
        }
        debug {
            signingConfig = signingConfigs.getByName("cutlog")
        }
    }

    // Compress the native libraries in the APK (onnxruntime is 22 MB raw); Android unpacks them once at install.
    packaging { jniLibs { useLegacyPackaging = true } }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isIncludeAndroidResources = true
        unitTests.all {
            it.systemProperty("robolectric.graphicsMode", "NATIVE")
            it.systemProperty("shots.dir", rootProject.layout.projectDirectory.dir("screenshots").asFile.path)
            it.maxHeapSize = "3g"
        }
    }
}

// No JDK 17 on this laptop: compile with the installed JDK (25) and target Java 17 bytecode.
kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.09.00")
    implementation(composeBom)
    // Kokoro natural voice: sherpa-onnx 1.13.8 (last release with espeak-ng; 2.x removed it), from its GitHub release.
    implementation(files("libs/sherpa-onnx-1.13.8.aar"))
    implementation("org.apache.commons:commons-compress:1.27.1") // unpacks the model's .tar.bz2 on the phone
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.0")
    implementation("androidx.core:core-ktx:1.19.1")

    implementation("com.squareup.okhttp3:okhttp:5.5.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")

    implementation("androidx.room:room-runtime:2.8.5")
    implementation("androidx.room:room-ktx:2.8.5")
    ksp("androidx.room:room-compiler:2.8.5")

    implementation("androidx.work:work-runtime-ktx:2.12.0")

    implementation("androidx.health.connect:connect-client:1.1.0")
    implementation("androidx.glance:glance-appwidget:1.1.1")
    implementation("androidx.glance:glance-material3:1.1.1")

    // Screenshot tests (Robolectric native graphics): ./gradlew testDebugUnitTest -> screenshots/*.png
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16")
    testImplementation(composeBom)
    testImplementation("androidx.compose.ui:ui-test-junit4")
    testImplementation("org.json:json:20260814")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
