rootProject.name = "codemap-intellij"

plugins {
    // Lets Gradle download the JDK 21 toolchain if it is not installed.
    id("org.gradle.toolchains.foojay-resolver-convention") version "0.10.0"
}
