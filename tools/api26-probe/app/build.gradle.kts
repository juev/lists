// A plain Activity probe for the exact candidate NativeStore/LogicalClock on API 26.
// minSdk 26 is the contract under test, not a lower bound to be raised.
plugins {
    id("com.android.application")
}

android {
    namespace = "org.evsyukov.lists.probe"
    compileSdk = 36

    defaultConfig {
        applicationId = "org.evsyukov.lists.probe"
        minSdk = 26
        targetSdk = 36
        versionCode = 2
        versionName = "api26-activity"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}
