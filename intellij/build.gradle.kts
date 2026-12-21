import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType
import org.jetbrains.intellij.platform.gradle.TestFrameworkType

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.4.21"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "dev.codemap"
// One version for the plugin and the VS Code extension: see ../vscode/package.json.
version = providers.gradleProperty("codemapVersion").getOrElse("0.1.0")

kotlin {
    jvmToolchain(21)
    // IntelliJ 2025.1 ships the Kotlin 2.1 standard library: compile against that API so the plugin runs on it.
    compilerOptions {
        apiVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_1
        languageVersion = org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_1
        // Call the platform's default interface methods instead of copying them into our classes,
        // which would make us override internal and deprecated methods we never touch.
        jvmDefault = org.jetbrains.kotlin.gradle.dsl.JvmDefaultMode.NO_COMPATIBILITY
    }
}

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        intellijIdeaCommunity("2025.1.7.2")
        // Java PSI + UAST. Kotlin files are read through UAST, which the bundled Kotlin plugin provides at runtime.
        bundledPlugin("com.intellij.java")
        // Python PSI, an optional dependency: ReviewMap maps Python code when the Python plugin is installed.
        // Its only 2025.1 build on the Marketplace needs 2025.1.7 (251.29188) or later.
        plugin("PythonCore", "251.29188.72")
        // For the tests only: Kotlin (read through UAST) and Groovy, which exercises the general extractor.
        bundledPlugin("org.jetbrains.kotlin")
        bundledPlugin("org.intellij.groovy")
        // Plugins the Python plugin requires: the full IDE loads them anyway, the test IDE only when asked.
        bundledPlugin("com.intellij.modules.json")
        bundledPlugin("org.toml.lang")
        testFramework(TestFrameworkType.Platform)
    }
    // The platform ships Gson (lib/util-8.jar); compile against it instead of bundling a second copy.
    compileOnly("com.google.code.gson:gson:2.11.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.opentest4j:opentest4j:1.3.0")
}

intellijPlatform {
    pluginConfiguration {
        ideaVersion {
            sinceBuild = "251"
            untilBuild = provider { null }
        }
    }
    // gradlew verifyPlugin: checks the plugin against real IDEs for missing or removed APIs.
    // -PverifyIdes=recommended checks every IDE JetBrains recommends for this version range (several GB of downloads).
    pluginVerification {
        ides {
            if (providers.gradleProperty("verifyIdes").orNull == "recommended") recommended()
            else create(IntelliJPlatformType.IntellijIdeaCommunity, "2025.1.7.2")
        }
    }
    // Release builds are signed and published with secrets from the environment (CI), never from the repository.
    signing {
        certificateChain = providers.environmentVariable("CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("PRIVATE_KEY")
        password = providers.environmentVariable("PRIVATE_KEY_PASSWORD")
    }
    publishing {
        token = providers.environmentVariable("PUBLISH_TOKEN")
    }
}

// The sandbox hot-reloads a plugin whose jar changed since the last run. ReviewMap is not
// unload-safe yet, so that reload leaves it half-loaded and the tool window blank.
// Restart the sandbox after rebuilding instead.
tasks.test {
    // Kotlin's K2 mode, as in the IDE.
    systemProperty("idea.kotlin.plugin.use.k2", "true")
    // ExtractBenchmarkTest measures on a real project when given one: -Dcodemap.benchmark=<folder>.
    System.getProperty("codemap.benchmark")?.let { systemProperty("codemap.benchmark", it) }
    maxHeapSize = "3g"
}

tasks.runIde {
    autoReload = false
    // Each map is also written here as JSON, for checking the extractors without reading the screen.
    systemProperty("codemap.dump", layout.buildDirectory.file("codemap-graph.json").get().asFile.absolutePath)
    // Opens the ReviewMap tool window in every project, so measuring on a project needs no clicks.
    systemProperty("codemap.autoOpen", "true")
    // The sandbox trusts every project it opens: no "Trust project?" dialog in the way of a measuring run.
    systemProperty("idea.trust.all.projects", "true")
}

// ---------------------------------------------------------------- shared web UI
// The graph UI lives in ../webview and is shared with the VS Code extension.
// It is built into a single index.html and packaged as the resource /webview/index.html.

val isWindows = System.getProperty("os.name").lowercase().contains("windows")
val npm = if (isWindows) "npm.cmd" else "npm"
val webviewDir = layout.projectDirectory.dir("../webview")
val webviewOut = layout.buildDirectory.dir("generated/webview")

val npmInstall = tasks.register<Exec>("npmInstall") {
    group = "webview"
    workingDir = webviewDir.asFile
    commandLine(npm, "install")
    inputs.file(webviewDir.file("package.json"))
    outputs.dir(webviewDir.dir("node_modules"))
}

val buildWebview = tasks.register<Exec>("buildWebview") {
    group = "webview"
    dependsOn(npmInstall)
    workingDir = webviewDir.asFile
    val outDir = webviewOut.get().dir("webview").asFile.absolutePath
    commandLine(npm, "run", "build", "--", "--outDir", outDir, "--emptyOutDir")
    inputs.dir(webviewDir.dir("src"))
    inputs.files(webviewDir.file("index.html"), webviewDir.file("vite.config.ts"), webviewDir.file("package.json"))
    outputs.dir(webviewOut)
}

sourceSets {
    main {
        resources.srcDir(files(webviewOut).builtBy(buildWebview))
    }
}
