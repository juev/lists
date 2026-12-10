// Same AGP as android/build.gradle.kts, so the probe compiles the candidate sources with
// the toolchain the shipping app uses. AGP 9 builds Kotlin in; there is no Kotlin plugin,
// no Compose and no AndroidX here on purpose.
plugins {
    id("com.android.application") version "9.4.1" apply false
}
